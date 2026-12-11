import { homedir } from "node:os";
import { join } from "node:path";
import { blockText, isoTime, maybeJson, record, str, type AgentUsage, type RecordMapper, type Row, type TimelineBuilder } from "./timeline.js";

/**
 * Codex's rollout files: `~/.codex/sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl` (or `$CODEX_HOME`), one
 * `{timestamp, type, payload}` record per line. The first record is `session_meta` (thread id, cwd).
 *
 * Codex 0.17x writes each finished item as `event_msg` / `item_completed` (`UserMessage`, `AgentMessage`, `Reasoning`,
 * `CommandExecution`, `FileChange`, `McpToolCall`, ...) next to the raw model items (`response_item`), and the turn
 * boundaries as `task_started` / `task_complete` / `turn_aborted`. The timeline uses the finished items: they carry
 * the user's own text (not the injected context the model sees) and the real shell commands with their output. Older
 * rollouts have no `item_completed`; for them `user_message` / `agent_message` events and the `response_item` tool calls
 * are used instead. Other record types are skipped.
 */

export function codexHome(home: string = homedir()): string {
  return process.env.CODEX_HOME || join(home, ".codex");
}

export function codexSessionsDir(home: string = homedir()): string {
  return join(codexHome(home), "sessions");
}

/** The permission mode a rollout's `turn_context` describes, as one of the Codex settings' mode ids. */
export function codexModeOf(context: Record<string, unknown>): string | undefined {
  const sandbox = (context.sandbox_policy as { type?: unknown } | undefined)?.type;
  if (sandbox === "read-only") return "read-only";
  if (sandbox === "danger-full-access") return "full-access";
  const reviewer = context.approvals_reviewer;
  if (typeof reviewer === "string" && reviewer !== "user") return "approve-for-me";
  return sandbox === "workspace-write" ? "ask" : undefined;
}

/** Whether a builder has seen `item_completed` records (new format): the legacy sources are then ignored. */
const itemMode = new WeakSet<TimelineBuilder>();

function itemText(content: unknown): string | undefined {
  return blockText(content, ["text", "Text", "input_text", "output_text"]);
}

function outputText(output: unknown): string | undefined {
  // Older rollouts store `{"output": "...", "metadata": {...}}` as a JSON string.
  const value = record(maybeJson(output));
  if (value && typeof value.output === "string") return value.output;
  return blockText(output, ["text", "input_text", "output_text"], 8192);
}

function completedItem(builder: TimelineBuilder, item: Row, key: string, at: string | undefined): void {
  switch (item.type) {
    case "UserMessage": {
      const text = itemText(item.content);
      const images = Array.isArray(item.content) && item.content.some((part) => /image/i.test(str(record(part)?.type) ?? ""));
      if (text || images) builder.user(key, text ? (images ? `${text}\n[Image attached]` : text) : "[Image attached]", at);
      return;
    }
    case "AgentMessage": {
      const text = itemText(item.content);
      if (text) builder.assistant(key, text, at);
      return;
    }
    case "Reasoning": {
      const summary = Array.isArray(item.summary_text) ? item.summary_text.filter((part) => typeof part === "string").join("\n") : "";
      const raw = Array.isArray(item.raw_content) ? item.raw_content.filter((part) => typeof part === "string").join("\n") : "";
      builder.reasoning(key, summary || raw, at);
      return;
    }
    case "CommandExecution": {
      const exitCode = typeof item.exit_code === "number" && Number.isSafeInteger(item.exit_code) ? item.exit_code : null;
      const cwd = str(item.cwd)?.replace(/^file:\/\//, "");
      builder.completedTool(key, "shell", { command: item.command }, str(item.aggregated_output),
        item.status === "failed" || (exitCode !== null && exitCode !== 0), at,
        { exitCode, ...(cwd ? { cwd } : {}), canceled: item.status === "declined" || item.status === "canceled" });
      return;
    }
    case "FileChange": {
      const changes = record(item.changes) ?? {};
      const failed = item.status === "failed";
      Object.entries(changes).slice(0, 64).forEach(([path, change], index) => {
        const detail = record(change);
        const kind = str(detail?.type);
        const sub = `${key}:${index}`;
        if (kind === "add") builder.completedTool(sub, "write", { path, content: detail?.content }, undefined, failed, at);
        else if (kind === "delete") builder.completedTool(sub, "delete", { path }, undefined, failed, at);
        else builder.completedTool(sub, "edit", { path, diff: detail?.unified_diff ?? detail?.diff }, undefined, failed, at);
      });
      return;
    }
    case "McpToolCall": {
      const name = [str(item.server), str(item.tool)].filter(Boolean).join(".") || "mcp";
      const result = record(item.result);
      const output = blockText(result?.content, ["text"], 8192) ?? (item.error ? JSON.stringify(item.error).slice(0, 2000) : undefined);
      builder.completedTool(key, name, item.arguments, output, item.status === "failed" || !!item.error, at);
      return;
    }
    case "Extension": {
      const query = str(item.query) ?? str(record(item.action)?.query);
      const results = Array.isArray(item.results)
        ? item.results.map((entry) => record(entry)).filter(Boolean).map((entry) => `${str(entry!.title) ?? ""} ${str(entry!.url) ?? ""}`.trim()).join("\n")
        : undefined;
      if (query) builder.completedTool(key, item.kind === "web.search" ? "web_search" : str(item.kind) ?? "extension", { query }, results, false, at);
      return;
    }
    case "ImageView": {
      const path = str(item.path)?.replace(/^file:\/\//, "");
      if (path) builder.completedTool(key, "view_image", { path }, undefined, false, at);
      return;
    }
    case "ContextCompaction":
      builder.compaction(key, at);
      return;
  }
}

/** Raw model tool items, used only for rollouts without `item_completed`. */
function legacyResponseItem(builder: TimelineBuilder, payload: Row, key: string, at: string | undefined): void {
  switch (payload.type) {
    case "function_call":
      builder.toolCall(key, str(payload.call_id), str(payload.name) ?? "tool", maybeJson(payload.arguments), at);
      return;
    case "custom_tool_call":
      builder.toolCall(key, str(payload.call_id), str(payload.name) ?? "tool", payload.input, at);
      return;
    case "local_shell_call": {
      const action = record(payload.action);
      builder.toolCall(key, str(payload.call_id) ?? str(payload.id), "shell", { command: action?.command }, at);
      return;
    }
    case "function_call_output":
    case "custom_tool_call_output":
    case "local_shell_call_output":
      builder.toolResult(key, str(payload.call_id), outputText(payload.output), record(payload.output)?.success === false, at);
      return;
    case "reasoning": {
      const summary = Array.isArray(payload.summary) ? payload.summary.map((part) => str(record(part)?.text) ?? "").filter(Boolean).join("\n") : "";
      builder.reasoning(key, summary, at);
      return;
    }
  }
}

/**
 * A rollout's `token_count` event: the latest call's tokens (`last_token_usage`; its input includes the cached part)
 * and the model's window (`model_context_window`).
 */
export function codexUsage(info: unknown): AgentUsage | undefined {
  const value = record(info);
  const last = record(value?.last_token_usage);
  if (!last) return undefined;
  const num = (source: Record<string, unknown>, key: string) => typeof source[key] === "number" && Number.isFinite(source[key]) ? source[key] as number : 0;
  const input = num(last, "input_tokens");
  const output = num(last, "output_tokens");
  const total = num(last, "total_tokens") || input + output;
  if (total <= 0) return undefined;
  const max = typeof value?.model_context_window === "number" && value.model_context_window > 0 ? value.model_context_window : undefined;
  return { inputTokens: input, cachedInputTokens: num(last, "cached_input_tokens"), outputTokens: output, contextWindowUsedTokens: total,
    ...(max ? { contextWindowMaxTokens: max } : {}) };
}

export const mapCodexRecord: RecordMapper = (builder, value, key) => {
  const payload = record(value.payload);
  if (!payload) return;
  const at = isoTime(value.timestamp);
  if (value.type === "turn_context") {
    if (typeof payload.model === "string") builder.settings.model = payload.model;
    if (typeof payload.effort === "string" || payload.effort === null) builder.settings.thinkingLevel = payload.effort;
    const mode = codexModeOf(payload);
    if (mode) builder.settings.mode = mode;
    return;
  }
  if (value.type === "event_msg" && payload.type === "token_count") {
    const usage = codexUsage(payload.info);
    if (usage) builder.settings.usage = usage;
    return;
  }
  if (value.type === "event_msg") {
    switch (payload.type) {
      case "item_completed": {
        itemMode.add(builder);
        const item = record(payload.item);
        if (item) completedItem(builder, item, str(item.id) ?? key, at);
        return;
      }
      case "task_started":
        builder.turnStarted();
        return;
      case "task_complete":
        builder.turnEnded(key, "completed");
        return;
      case "turn_aborted":
        builder.notice(key, payload.reason === "interrupted" ? "Interrupted by the user." : `Turn aborted${typeof payload.reason === "string" ? `: ${payload.reason}` : ""}.`, at, "warning");
        builder.turnEnded(key, "aborted");
        return;
      case "error":
        if (typeof payload.message === "string") builder.error(key, payload.message, at);
        return;
      case "user_message":
        if (!itemMode.has(builder) && typeof payload.message === "string") builder.user(key, payload.message, at);
        return;
      case "agent_message":
        if (!itemMode.has(builder) && typeof payload.message === "string") builder.assistant(key, payload.message, at);
        return;
    }
    return;
  }
  if (itemMode.has(builder)) return;
  if (value.type === "response_item") legacyResponseItem(builder, payload, key, at);
  else if (value.type === "compacted") builder.compaction(key, at);
};

/** The thread id and cwd of a rollout's first line (`session_meta`), or undefined. */
export interface CodexMeta {
  id: string;
  cwd: string;
  timestamp?: string;
  /** The client that wrote it: `codex-tui` (the interactive TUI), `codex_exec`, ... */
  originator?: string;
  /** Transport the thread came through (`cli`, `vscode` — the TUI also reports `vscode` when it runs over the app server). */
  source?: string;
  /** `user` for a top-level thread; sub-agent threads say otherwise. */
  threadSource?: string;
}

export function parseCodexMeta(firstLine: string): CodexMeta | undefined {
  try {
    const value = record(JSON.parse(firstLine));
    const payload = record(value?.payload);
    if (value?.type !== "session_meta" || !payload) return undefined;
    const id = str(payload.id) ?? str(payload.session_id);
    const cwd = str(payload.cwd);
    const source = typeof payload.source === "string" ? payload.source : undefined;
    const originator = str(payload.originator);
    const threadSource = str(payload.thread_source);
    return id && cwd ? {
      id, cwd,
      ...(isoTime(payload.timestamp) ? { timestamp: isoTime(payload.timestamp) } : {}),
      ...(source ? { source } : {}),
      ...(originator ? { originator } : {}),
      ...(threadSource ? { threadSource } : {}),
    } : undefined;
  } catch {
    return undefined;
  }
}
