import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { NativeTurnEnd } from "../types.js";

/**
 * Shared building blocks for the transcript-backed agents (Claude Code, Codex, Cursor CLI, DSH): each agent's record
 * mapper feeds a {@link TimelineBuilder}, which keeps the Paseo rows, pairs tool results with their calls, and tracks the
 * native turn state. Rows are built once, in file order, and never rewritten except tool calls, which Paseo merges by
 * `callId` (running, then completed or failed).
 */

export type Row = Record<string, unknown>;
type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type Json = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

export function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function bounded(value: unknown, limit = 8192): string | undefined {
  const text = str(value);
  return text !== undefined && text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** ISO timestamp from an ISO string, epoch milliseconds or epoch seconds (values below 1e11). */
export function isoTime(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const date = new Date(value < 1e11 ? value * 1000 : value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  if (typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value)) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  return undefined;
}

/** Text of a string, or of the `text` blocks of a content array (other block types are skipped). */
export function blockText(content: unknown, types: readonly string[] = ["text"], limit = 32_768): string | undefined {
  if (typeof content === "string") return bounded(content, limit) || undefined;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const part = record(block);
    if (part && types.includes(str(part.type) ?? "") && typeof part.text === "string" && part.text) parts.push(part.text);
  }
  return bounded(parts.join("\n"), limit) || undefined;
}

/** Parse a JSON-encoded argument string; anything else is returned as is. */
export function maybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try { return JSON.parse(trimmed); } catch { return value; }
}

/** A short structured preview of tool arguments: scalars only, no nested state or binary payloads. */
export function inputPreview(input: unknown): Json {
  if (typeof input === "string") return bounded(input, 1024) ?? "";
  const args = record(input);
  if (!args) return null;
  const preview: Record<string, Json> = Object.create(null);
  let inspected = 0;
  for (const key in args) {
    if (++inspected > 16) break;
    if (/signature|base64|image|data|attachment|opaque|encrypted/i.test(key)) continue;
    const value = args[key];
    if (typeof value === "string") preview[key.slice(0, 80)] = bounded(value, 256) ?? "";
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) preview[key.slice(0, 80)] = value;
  }
  return preview;
}

const SHELL_TOOLS = new Set(["bash", "shell", "exec_command", "run_terminal_cmd", "run_shell_command", "local_shell", "terminal"]);
const READ_TOOLS = new Set(["read", "read_file", "view", "readfile"]);
const EDIT_TOOLS = new Set(["edit", "multiedit", "str_replace", "strreplace", "search_replace", "apply_patch", "edit_file", "replace"]);
const WRITE_TOOLS = new Set(["write", "write_file", "create_file", "writefile"]);
const SEARCH_TOOLS: Record<string, "grep" | "glob" | "web_search" | "search"> = {
  grep: "grep", glob: "glob", websearch: "web_search", web_search: "web_search", search: "search", codebase_search: "search",
  grep_search: "grep", file_search: "glob", find: "glob", ls: "glob",
};

/** The command of a shell tool's arguments: a string, or an argv array (the last element of `sh -lc <script>`). */
function shellCommand(args: Row | undefined): string | undefined {
  const command = args?.command ?? args?.cmd ?? args?.script;
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    const argv = command as string[];
    return argv.length === 3 && /(^|\/)(ba|z|da)?sh$/.test(argv[0]!) && /^-l?c$/.test(argv[1]!) ? argv[2] : argv.join(" ");
  }
  return undefined;
}

/**
 * Paseo's tool detail for a tool call, by tool name across the agents' naming (Claude `Bash`/`Read`/`Edit`, Cursor
 * `Shell`/`Read`, DSH `bash`/`read`, ...). Unknown tools keep a short argument preview and the output text.
 */
export function toolDetail(name: string, input: unknown, output?: string, extra: { exitCode?: number | null; cwd?: string } = {}): ProviderToolCallDetail {
  const args = record(input);
  const key = name.toLowerCase();
  const path = bounded(args?.file_path ?? args?.path ?? args?.target_file ?? args?.filePath, 2048);
  if (SHELL_TOOLS.has(key)) {
    const command = shellCommand(args) ?? (typeof input === "string" ? input : undefined);
    if (command !== undefined) {
      return { type: "shell", command: bounded(command, 8192) ?? "", ...(output !== undefined ? { output } : {}),
        ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}), ...(extra.cwd ? { cwd: extra.cwd } : {}) };
    }
  }
  if (READ_TOOLS.has(key) && path) {
    const offset = args?.offset;
    const limit = args?.limit;
    return { type: "read", filePath: path, ...(output !== undefined ? { content: output } : {}),
      ...(typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 ? { offset } : {}),
      ...(typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0 ? { limit } : {}) };
  }
  if (EDIT_TOOLS.has(key) && path) {
    const edits = Array.isArray(args?.edits) && args.edits.length === 1 ? record(args.edits[0]) : undefined;
    return { type: "edit", filePath: path,
      oldString: bounded(args?.old_string ?? args?.oldText ?? args?.old_str ?? edits?.old_string ?? edits?.oldText),
      newString: bounded(args?.new_string ?? args?.newText ?? args?.new_str ?? edits?.new_string ?? edits?.newText),
      ...(typeof args?.diff === "string" ? { unifiedDiff: bounded(args.diff) } : {}) };
  }
  if (WRITE_TOOLS.has(key) && path) return { type: "write", filePath: path, content: bounded(args?.content ?? args?.contents) };
  const search = SEARCH_TOOLS[key];
  const query = bounded(args?.pattern ?? args?.query ?? args?.glob_pattern ?? args?.search_term, 1024);
  if (search && query) return { type: "search", query, toolName: search, ...(output !== undefined ? { content: output } : {}) };
  if ((key === "webfetch" || key === "web_fetch" || key === "fetch") && typeof args?.url === "string") {
    return { type: "fetch", url: bounded(args.url, 2048)!, ...(typeof args.prompt === "string" ? { prompt: bounded(args.prompt, 1024) } : {}),
      ...(output !== undefined ? { result: output } : {}) };
  }
  if ((key === "task" || key === "agent") && args) {
    return { type: "sub_agent", subAgentType: bounded(args.subagent_type, 256), description: bounded(args.description, 1024), log: output ?? "" };
  }
  return { type: "unknown", input: inputPreview(input), output: output ?? null };
}

/** Rows kept per transcript; the oldest are dropped first. */
export const MAX_TIMELINE_ROWS = 4000;
/** Bound for one tool output or error text. */
export const OUTPUT_LIMIT = 8192;

interface PendingCall { id: string; name: string; input: unknown; extra?: { cwd?: string } }

export interface BuiltTimeline {
  items: ProviderTimelineItem[];
  timestamps: Record<string, string>;
  title?: string;
  updatedAt?: string;
  turnState: "idle" | "working" | "unknown";
  lastTurnEnd?: NativeTurnEnd;
  lastTurnEndId?: string;
  settings?: AgentSettings;
}

/** The agent's model, thinking level and permission mode as its session file last recorded them; absent = not recorded. */
/** Tokens of the latest model call, as the agent's own records give them (Paseo's context meter). */
export interface AgentUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  contextWindowUsedTokens?: number;
  contextWindowMaxTokens?: number;
}

export interface AgentSettings { model?: string; thinkingLevel?: string | null; mode?: string; usage?: AgentUsage }

/**
 * Incremental row builder for one transcript file. `namespace` prefixes every row id, so rows from two files (or two
 * readings of a rewritten file) never share an id. Ids come from the caller's per-record key, which must be stable for
 * the same record across readings (a line number, a record uuid or sequence number).
 */
export class TimelineBuilder {
  private items: ProviderTimelineItem[] = [];
  private readonly timestamps = new Map<string, string>();
  private readonly positions = new Map<string, number>();
  private readonly calls = new Map<string, PendingCall>();
  private readonly users = new Set<string>();
  title?: string;
  updatedAt?: string;
  turnState: "idle" | "working" | "unknown" = "idle";
  lastTurnEnd?: NativeTurnEnd;
  lastTurnEndId?: string;
  /** Set by a mapper as settings records go by; the latest record wins. */
  settings: AgentSettings = {};

  constructor(readonly namespace: string, private readonly hooks: { onUser?: (text: string, id: string) => string | undefined } = {}) {}

  id(key: string, kind: string, index = 0): string {
    return `${this.namespace}:${key}:${kind}${index ? `:${index}` : ""}`;
  }

  private add(item: ProviderTimelineItem, at: string | undefined): void {
    if (this.positions.has(item.id)) return;
    this.positions.set(item.id, this.items.length);
    this.items.push(item);
    if (at) {
      this.timestamps.set(item.id, at);
      this.updatedAt = at;
    }
    if (this.items.length > MAX_TIMELINE_ROWS * 1.25) this.trim();
  }

  private trim(): void {
    const drop = this.items.length - MAX_TIMELINE_ROWS;
    const dropped = this.items.splice(0, drop);
    for (const item of dropped) {
      this.timestamps.delete(item.id);
      this.positions.delete(item.id);
    }
    for (const [id, position] of this.positions) this.positions.set(id, position - drop);
  }

  user(key: string, text: string, at?: string, messageId?: string): void {
    const id = this.id(key, "user");
    if (this.positions.has(id) || !text.trim()) return;
    this.users.add(id);
    const clientMessageId = this.hooks.onUser?.(text, id);
    this.add({ type: "user_message", id, text, ...(messageId ? { messageId } : {}), ...(clientMessageId ? { clientMessageId } : {}) }, at);
    this.turnStarted();
  }

  assistant(key: string, text: string, at?: string, index = 0): void {
    if (text.trim()) this.add({ type: "assistant_message", id: this.id(key, "assistant", index), text }, at);
  }

  reasoning(key: string, text: string, at?: string, index = 0): void {
    if (text.trim()) this.add({ type: "reasoning", id: this.id(key, "reasoning", index), text: bounded(text, 32_768)! }, at);
  }

  notice(key: string, message: string, at?: string, level: "info" | "warning" | "error" = "info"): void {
    if (message.trim()) this.add({ type: "notification", id: this.id(key, "notice"), level, message: bounded(message, 4000)! }, at);
  }

  error(key: string, message: string, at?: string): void {
    if (message.trim()) this.add({ type: "error", id: this.id(key, "error"), message: bounded(message, 4000)! }, at);
  }

  compaction(key: string, at?: string, preTokens?: number): void {
    this.add({ type: "compaction", id: this.id(key, "compaction"), status: "completed", ...(preTokens !== undefined ? { preTokens } : {}) }, at);
  }

  /** A tool call; `callId` is the agent's own id when it has one (results are paired by it). */
  toolCall(key: string, callId: string | undefined, name: string, input: unknown, at?: string, index = 0, extra?: { cwd?: string }): string {
    const id = this.id(key, "tool", index);
    if (this.positions.has(id)) return id;
    const label = bounded(name, 256) || "tool";
    if (callId) this.calls.set(callId, { id, name: label, input, ...(extra ? { extra } : {}) });
    this.add({ type: "tool_call", id, callId: id, name: label, detail: toolDetail(label, input, undefined, extra), status: "running", error: null }, at);
    return id;
  }

  /** The result of call `callId`; a result with no known call becomes its own completed row. */
  toolResult(key: string, callId: string | undefined, output: string | undefined, failed: boolean, at?: string,
    extra: { name?: string; input?: unknown; exitCode?: number | null; canceled?: boolean } = {}): void {
    const call = callId ? this.calls.get(callId) : undefined;
    if (callId) this.calls.delete(callId);
    const name = call?.name ?? bounded(extra.name, 256) ?? "tool";
    const id = call?.id ?? this.id(key, "tool-result");
    const text = output === undefined ? undefined : bounded(output, OUTPUT_LIMIT);
    const detail = toolDetail(name, call?.input ?? extra.input, text, { ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}), ...(call?.extra ?? {}) });
    const base = { type: "tool_call" as const, id, callId: id, name, detail };
    const item: ToolItem = extra.canceled ? { ...base, status: "canceled", error: null }
      : failed ? { ...base, status: "failed", error: bounded(output, 2000) || "The tool failed." }
        : { ...base, status: "completed", error: null };
    const position = this.positions.get(id);
    if (position !== undefined) this.items[position] = item;
    else this.add(item, at);
    if (at) this.updatedAt = at;
  }

  /** A complete tool call whose result came with it (one record). */
  completedTool(key: string, name: string, input: unknown, output: string | undefined, failed: boolean, at?: string,
    extra: { exitCode?: number | null; cwd?: string; canceled?: boolean } = {}): void {
    const callId = `${key}:inline`;
    this.toolCall(key, callId, name, input, at, 0, extra.cwd ? { cwd: extra.cwd } : undefined);
    this.toolResult(key, callId, output, failed, at, extra);
  }

  turnStarted(): void {
    this.turnState = "working";
    this.lastTurnEnd = undefined;
    this.lastTurnEndId = undefined;
  }

  turnEnded(key: string, end: NativeTurnEnd): void {
    this.turnState = "idle";
    this.lastTurnEnd = end;
    this.lastTurnEndId = `${this.namespace}:${key}:end`;
    // Calls still open when the turn ends never get a result: show them as finished, not spinning forever.
    for (const [callId, call] of this.calls) {
      const position = this.positions.get(call.id);
      const item = position === undefined ? undefined : this.items[position];
      if (item?.type === "tool_call" && item.status === "running") {
        this.items[position!] = { ...item, status: end === "aborted" ? "canceled" : "completed", error: null };
      }
      this.calls.delete(callId);
    }
  }

  build(): BuiltTimeline {
    const items = [...this.items];
    const timestamps: Record<string, string> = {};
    for (const item of items) {
      const at = this.timestamps.get(item.id);
      if (at) timestamps[item.id] = at;
    }
    return {
      items, timestamps, turnState: this.turnState,
      ...(this.title ? { title: this.title } : {}),
      ...(this.updatedAt ? { updatedAt: this.updatedAt } : {}),
      ...(this.lastTurnEnd ? { lastTurnEnd: this.lastTurnEnd } : {}),
      ...(this.lastTurnEndId ? { lastTurnEndId: this.lastTurnEndId } : {}),
      ...(Object.keys(this.settings).length ? { settings: { ...this.settings } } : {}),
    };
  }
}

/** One agent's record format: map a parsed record into the builder. `key` is stable per record across readings. */
export type RecordMapper = (builder: TimelineBuilder, value: Row, key: string) => void;
