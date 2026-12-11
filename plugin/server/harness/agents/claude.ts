import { homedir } from "node:os";
import { join } from "node:path";
import { claudeModeId, claudeSettingsReply } from "./claude-settings.js";
import type { AgentUsage } from "./timeline.js";

/**
 * Context window of a Claude model in tokens. Claude Code doesn't record it, so it comes from the model id: the Claude 5
 * family, Opus 4.6-4.8 and Sonnet 4.6 have 1M; older models 200K. Unknown ids get none (the meter then shows no total).
 */
export function claudeContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  if (/^claude-(fable|mythos|opus|sonnet|haiku)-5\b|^claude-opus-4-[678]\b|^claude-sonnet-4-6\b|\[1m\]/.test(model)) return 1_000_000;
  if (/^claude-(opus|sonnet|haiku)-(4|3)/.test(model)) return 200_000;
  return undefined;
}

/** One assistant record's `usage`: the context it used is everything sent in (uncached, cache writes and cache reads). */
export function claudeUsage(raw: unknown, model: string | undefined): AgentUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const num = (key: string) => typeof value[key] === "number" && Number.isFinite(value[key]) ? value[key] as number : 0;
  const input = num("input_tokens");
  const written = num("cache_creation_input_tokens");
  const read = num("cache_read_input_tokens");
  const output = num("output_tokens");
  const used = input + written + read;
  if (used <= 0) return undefined;
  const max = claudeContextWindow(model);
  return { inputTokens: input + written + read, cachedInputTokens: read, outputTokens: output, contextWindowUsedTokens: used,
    ...(max ? { contextWindowMaxTokens: max } : {}) };
}
import { blockText, bounded, isoTime, record, str, type RecordMapper, type Row, type TimelineBuilder } from "./timeline.js";

/**
 * Claude Code's session transcript: `~/.claude/projects/<slug>/<session-id>.jsonl`, one JSON record per line, appended
 * while the agent runs.
 *
 * Ported from `packages/transcripts/src/index.ts` (`claudeTranscriptPath`, `slugifyCwd`, `parseClaudeRecord`) in the same
 * author's paseo-herdr-group repository, and extended here: thinking blocks, tool-result pairing with status, slash
 * command records, compaction, interrupts and turn ends. Record types this reader does not know (`attachment`,
 * `file-history-snapshot`, `queue-operation`, `api-request-blob`, ...) are skipped.
 */

/**
 * Claude Code's project directory name for a working directory: every character other than an ASCII letter or digit
 * becomes `-` (`/home/me/.x/my_repo` → `-home-me--x-my-repo`). The vendored rule replaced only `/`, `\` and `:`.
 */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export function claudeProjectsDir(home: string = homedir()): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects");
}

/** The expected transcript path; the file may live under another project slug if the agent changed directory. */
export function claudeTranscriptPath(cwd: string, sessionId: string, home: string = homedir()): string {
  return join(claudeProjectsDir(home), claudeProjectSlug(cwd), `${sessionId}.jsonl`);
}

const INTERRUPTED = /^\[Request interrupted by user/;

/** `<command-name>/x</command-name><command-args>y</command-args>` as `/x y`; undefined for anything else. */
function slashCommand(text: string): string | undefined {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]?.trim();
  if (!name) return undefined;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  return `${name.startsWith("/") ? name : `/${name}`}${args ? ` ${args}` : ""}`;
}

/** Claude Code's own wrappers around output it shows in the terminal, never typed by the user. */
const HIDDEN_USER_TEXT = /^\s*<(local-command-caveat|local-command-stdout|local-command-stderr|system-reminder|bash-stdout|bash-stderr|task-notification)>/;

function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const part = record(block);
    if (part?.type === "text" && typeof part.text === "string") parts.push(part.text);
    else if (part?.type === "image") parts.push("[Image]");
  }
  return parts.join("\n");
}

function userRecord(builder: TimelineBuilder, value: Row, message: Row, key: string, at: string | undefined): void {
  const content = message.content;
  if (value.isCompactSummary === true) {
    builder.notice(key, "Conversation compacted; the earlier context was summarised.", at);
    return;
  }
  if (Array.isArray(content)) {
    let toolResults = 0;
    content.forEach((block, index) => {
      const part = record(block);
      if (part?.type !== "tool_result") return;
      toolResults++;
      builder.toolResult(`${key}:${index}`, str(part.tool_use_id), toolResultText(part.content), part.is_error === true, at);
    });
    if (toolResults) return;
  }
  if (value.isMeta === true) return;
  const text = blockText(content);
  const images = Array.isArray(content) && content.some((block) => record(block)?.type === "image");
  if (!text && images) {
    builder.user(key, "[Image attached]", at, str(value.uuid));
    return;
  }
  if (!text) return;
  if (INTERRUPTED.test(text.trim())) {
    builder.notice(key, "Interrupted by the user.", at, "warning");
    builder.turnEnded(key, "aborted");
    return;
  }
  const command = slashCommand(text);
  if (command) {
    builder.user(key, command, at, str(value.uuid));
    return;
  }
  if (/^\s*<local-command-stdout>/.test(text)) {
    const reply = claudeSettingsReply(text);
    if (reply?.model) builder.settings.model = reply.model;
    if (reply?.thinkingLevel) builder.settings.thinkingLevel = reply.thinkingLevel;
  }
  if (HIDDEN_USER_TEXT.test(text)) return;
  builder.user(key, images ? `${text}\n[Image attached]` : text, at, str(value.uuid));
}

function assistantRecord(builder: TimelineBuilder, message: Row, key: string, at: string | undefined): void {
  const content = message.content;
  if (typeof content === "string") builder.assistant(key, content, at);
  if (Array.isArray(content)) {
    content.forEach((block, index) => {
      const part = record(block);
      if (!part) return;
      if (part.type === "text" && typeof part.text === "string") builder.assistant(key, part.text, at, index);
      else if (part.type === "thinking" && typeof part.thinking === "string") builder.reasoning(key, part.thinking, at, index);
      else if (part.type === "tool_use" && typeof part.name === "string") builder.toolCall(key, str(part.id), part.name, part.input, at, index);
    });
  }
  switch (message.stop_reason) {
    case "end_turn":
    case "stop_sequence":
    case "max_tokens": builder.turnEnded(key, "completed"); break;
    case "refusal": builder.turnEnded(key, "error"); break;
  }
}

export const mapClaudeRecord: RecordMapper = (builder, value, fallbackKey) => {
  // Subagent (sidechain) records belong to the subagent's own conversation.
  if (value.isSidechain === true) return;
  const key = str(value.uuid) ?? fallbackKey;
  const at = isoTime(value.timestamp);
  switch (value.type) {
    case "user": {
      const message = record(value.message);
      if (message?.role === "user") userRecord(builder, value, message, key, at);
      return;
    }
    case "assistant": {
      const message = record(value.message);
      if (message?.role !== "assistant") return;
      if (value.isApiErrorMessage === true || value.error) {
        builder.error(key, blockText(message.content) ?? "The model request failed.", at);
        builder.turnEnded(key, "error");
        return;
      }
      if (typeof message.model === "string" && /^claude-/.test(message.model)) builder.settings.model = message.model;
      if (typeof value.effort === "string") builder.settings.thinkingLevel = value.effort;
      if (value.isSidechain !== true) {
        const usage = claudeUsage(message.usage, typeof message.model === "string" ? message.model : builder.settings.model);
        if (usage) builder.settings.usage = usage;
      }
      assistantRecord(builder, message, key, at);
      return;
    }
    case "permission-mode":
      if (typeof value.permissionMode === "string") builder.settings.mode = claudeModeId(value.permissionMode);
      return;
    case "system":
      if (value.subtype === "compact_boundary") {
        const pre = record(value.compactMetadata)?.preTokens;
        builder.compaction(key, at, typeof pre === "number" && Number.isSafeInteger(pre) && pre >= 0 ? pre : undefined);
      } else if (value.subtype === "api_error" && typeof value.content === "string") {
        builder.notice(key, bounded(value.content, 2000)!, at, "warning");
      }
      return;
    case "ai-title":
    case "summary": {
      const title = str(value.aiTitle) ?? str(value.summary);
      if (title?.trim()) builder.title = title.trim().slice(0, 512);
      return;
    }
  }
};
