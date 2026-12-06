import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { record, str, type RecordMapper, type TimelineBuilder } from "./timeline.js";

/**
 * Cursor CLI (`cursor-agent`) keeps two records per chat:
 * - `~/.cursor/chats/<md5(cwd)>/<chat id>/store.db`, a SQLite store the running process holds open, with `meta.json`
 *   (`cwd`, `title`, `updatedAtMs`) beside it;
 * - `~/.cursor/projects/<slug(cwd)>/agent-transcripts/<chat id>/<chat id>.jsonl`, a JSONL transcript it appends after
 *   each step. This reader uses the transcript: `{role, message: {content: [...]}}` lines with `text` and `tool_use`
 *   blocks (thinking is folded into the text), and `{type: "turn_ended", status}` lines.
 *
 * The transcript has no record ids, timestamps or tool results: tool calls show their arguments only, and a call counts
 * as finished once a later record appears. It is also not append-only: when a turn starts, Cursor drops the previous
 * `turn_ended` line and writes the prompt in its place (same file), and a prompt stopped before its first step may never
 * be written. The reader therefore reads the whole file after each change (`JsonlDocument`), and rows are keyed by
 * message order (`m<n>`, and `m<n>e` for the turn end after message n), not by line number.
 */

export function cursorHome(home: string = homedir()): string {
  return join(home, ".cursor");
}

/** Cursor's project folder name: runs of non-alphanumerics become one `-`, trimmed (`/home/me/my_app` → `home-me-my-app`). */
export function cursorProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
}

export function cursorChatsDir(cwd: string, home: string = homedir()): string {
  return join(cursorHome(home), "chats", createHash("md5").update(cwd).digest("hex"));
}

export function cursorTranscriptPath(cwd: string, chatId: string, home: string = homedir()): string {
  return join(cursorHome(home), "projects", cursorProjectSlug(cwd), "agent-transcripts", chatId, `${chatId}.jsonl`);
}

/** The user's own words: Cursor wraps a prompt as `<timestamp>…</timestamp>\n<user_query>\n…\n</user_query>`. */
export function cursorUserText(text: string): string {
  const query = /<user_query>\n?([\s\S]*?)\n?<\/user_query>/.exec(text)?.[1];
  return (query ?? text.replace(/<timestamp>[\s\S]*?<\/timestamp>\s*/g, "")).trim();
}

/** Tool calls of the last assistant record that no later record has closed yet. */
const openCalls = new WeakMap<TimelineBuilder, string[]>();
/** Messages mapped so far into each builder (one builder per whole-file reading). */
const messageCount = new WeakMap<TimelineBuilder, number>();

function closeOpenCalls(builder: TimelineBuilder, key: string): void {
  for (const callId of openCalls.get(builder) ?? []) builder.toolResult(key, callId, undefined, false);
  openCalls.set(builder, []);
}

/** Builders fed from `store.db` (rows keyed by message blob, results present) rather than the JSONL transcript. */
const storeMode = new WeakSet<TimelineBuilder>();

/** Whether a failed Cursor tool result says so: the `isError` flag, or a high-level outcome other than `success`. */
function cursorResultFailed(message: Record<string, unknown>): boolean {
  const high = record(record(record(message.providerOptions)?.cursor)?.highLevelToolCallResult);
  if (high?.isError === true) return true;
  const output = record(high?.output);
  return !!output && !("success" in output) && Object.keys(output).some((key) => /error|fail|reject|denied|abort/i.test(key));
}

function resultText(part: Record<string, unknown>): string {
  if (typeof part.result === "string") return part.result;
  const content = Array.isArray(part.experimental_content) ? part.experimental_content : [];
  const text = content.map(record).filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block!.text as string).join("\n");
  return text || (part.result === undefined ? "" : JSON.stringify(part.result));
}

/** One message of Cursor's `store.db` (AI SDK shape), keyed by its blob. */
function mapStoreMessage(builder: TimelineBuilder, value: Record<string, unknown>, key: string): void {
  storeMode.add(builder);
  const role = str(value.role);
  const content = value.content;
  // The system prompt and the injected `<user_info>` context (string content) are not conversation.
  if (role === "system" || !Array.isArray(content)) return;
  if (role === "user") {
    // A prompt after calls that never got a result: that turn was stopped.
    if (openCalls.get(builder)?.length) {
      openCalls.set(builder, []);
      builder.turnEnded(`${key}:stopped`, "aborted");
    }
    content.forEach((block, index) => {
      const part = record(block);
      if (part?.type === "text" && typeof part.text === "string") builder.user(index ? `${key}:${index}` : key, cursorUserText(part.text));
    });
    return;
  }
  if (role === "assistant") {
    const calls = openCalls.get(builder) ?? [];
    content.forEach((block, index) => {
      const part = record(block);
      if (!part) return;
      if (part.type === "text" && typeof part.text === "string") builder.assistant(key, part.text, undefined, index);
      else if (part.type === "reasoning" && typeof part.text === "string") builder.reasoning(key, part.text, undefined, index);
      else if (part.type === "tool-call" && typeof part.toolName === "string") {
        const callId = str(part.toolCallId) ?? `${key}:${index}`;
        builder.toolCall(key, callId, part.toolName, part.args ?? part.input, undefined, index);
        calls.push(callId);
      }
    });
    openCalls.set(builder, calls);
    return;
  }
  if (role === "tool") {
    const failed = cursorResultFailed(value);
    for (const block of content) {
      const part = record(block);
      const callId = str(part?.toolCallId);
      if (part?.type !== "tool-result" || !callId) continue;
      const text = resultText(part);
      // Shell results start with the command's exit code.
      const exit = /^Exit code: (-?\d+)/.exec(text)?.[1];
      const exitCode = exit === undefined ? undefined : Number(exit);
      builder.toolResult(key, callId, text, failed || (exitCode !== undefined && exitCode !== 0), undefined, exitCode === undefined ? {} : { exitCode });
      openCalls.set(builder, (openCalls.get(builder) ?? []).filter((open) => open !== callId));
    }
  }
}

export const mapCursorRecord: RecordMapper = (builder, value, sourceKey) => {
  const messages = messageCount.get(builder) ?? 0;
  if (value.type === "turn_ended") {
    const key = storeMode.has(builder) ? sourceKey : `m${messages}e`;
    // Calls still open at the end of the turn are settled by `turnEnded` (canceled when the turn was aborted).
    openCalls.set(builder, []);
    const status = str(value.status);
    if (status === "error") builder.error(key, `The turn ended with an error${typeof value.error === "string" ? `: ${value.error}` : "."}`);
    if (status === "aborted") builder.notice(key, "Turn aborted.", undefined, "warning");
    builder.turnEnded(key, status === "error" ? "error" : status === "aborted" ? "aborted" : status === "success" ? "completed" : "unknown");
    return;
  }
  // Store messages carry `content` directly; transcript lines wrap it in `message`.
  if (value.message === undefined && typeof value.role === "string") {
    mapStoreMessage(builder, value, sourceKey);
    return;
  }
  const role = str(value.role);
  const content = record(value.message)?.content;
  if ((role !== "user" && role !== "assistant") || !Array.isArray(content)) return;
  messageCount.set(builder, messages + 1);
  const key = `m${messages + 1}`;
  closeOpenCalls(builder, key);
  const calls: string[] = [];
  content.forEach((block, index) => {
    const part = record(block);
    if (part?.type === "text" && typeof part.text === "string") {
      if (role === "user") builder.user(index ? `${key}:${index}` : key, cursorUserText(part.text));
      else builder.assistant(key, part.text, undefined, index);
    } else if (role === "assistant" && part?.type === "tool_use" && typeof part.name === "string") {
      const callId = `${key}:${index}`;
      builder.toolCall(key, callId, part.name, part.input, undefined, index);
      calls.push(callId);
    }
  });
  openCalls.set(builder, calls);
};
