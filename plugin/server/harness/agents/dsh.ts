import { homedir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { blockText, isoTime, maybeJson, record, str, type RecordMapper } from "./timeline.js";

/**
 * DSH (DeepSeek Harness) sessions: `$DSH_HOME/sessions/<slug>/<session id>/session.v4.jsonl.zstd` (`~/.dsh` by
 * default; some directories are named `session-<id>`). DSH appends one zstd frame per write, so the file is a series of
 * independent frames whose decoded text is JSONL: a `session` header, then `{type, seq, time, data}` records.
 *
 * `dshSessionPath`, `decodeDshFrames` and the frame-splitting approach are ported from `packages/transcripts/src/index.ts`
 * in the same author's paseo-herdr-group repository. The record mapping is rewritten for DSH 0.2 session v4: assistant
 * content parts are `reasoning`, `text` and `tool-call` (JSON-string arguments), results come as `tool/result`, turns as
 * `turn/start` / `turn/end`. The `tool/call` records repeat the assistant's tool-call parts and are skipped.
 */

/** Node's zstd decoder (Node 22.15 / 23.8 and later); absent on older runtimes. */
const zstdDecompressSync = (zlib as unknown as { zstdDecompressSync?: (buffer: Buffer) => Buffer }).zstdDecompressSync;

/** zstd frame magic number: `0x28 0xB5 0x2F 0xFD`. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export function dshHome(home: string = homedir()): string {
  return process.env.DSH_HOME || join(home, ".dsh");
}

/** DSH treats the cwd as a directory and wraps the slug in dashes: `/home/ubuntu` → `--home-ubuntu--`. */
export function dshProjectSlug(cwd: string): string {
  const withSlash = cwd.endsWith("/") ? cwd : `${cwd}/`;
  return `-${withSlash.replace(/[/\\:]/g, "-")}-`;
}

export function dshSessionPath(cwd: string, sessionId: string, home: string = dshHome()): string {
  return join(home, "sessions", dshProjectSlug(cwd), sessionId, "session.v4.jsonl.zstd");
}

/** True when every non-empty line is a complete JSON value. */
function linesAreJson(text: string): boolean {
  for (const line of text.split("\n")) {
    if (!line) continue;
    try { JSON.parse(line); } catch { return false; }
  }
  return true;
}

/**
 * Decode as many complete zstd frames as possible from `buffer`. Returns the concatenated UTF-8 text and how many bytes
 * were consumed; a partial final frame is left for the next call. The magic can also occur inside a compressed payload,
 * so successive boundaries are tried until a candidate decodes. Node decodes a truncated frame without an error, so the
 * last frame counts only when its text ends on a record boundary and every line parses.
 */
export function decodeDshFrames(buffer: Buffer): { text: string; consumedBytes: number } {
  if (!zstdDecompressSync) throw new Error(`DSH session files are zstd-compressed, which needs Node 22.15 or later on the Paseo daemon host (this is ${process.version}).`);
  const decompress = zstdDecompressSync;
  const offsets: number[] = [];
  for (let at = buffer.indexOf(ZSTD_MAGIC); at !== -1; at = buffer.indexOf(ZSTD_MAGIC, at + ZSTD_MAGIC.length)) offsets.push(at);
  let text = "";
  let consumedBytes = 0;
  let index = 0;
  while (index < offsets.length) {
    const start = offsets[index]!;
    let decoded: Buffer | undefined;
    let next = index + 1;
    let end = buffer.length;
    for (;;) {
      end = next < offsets.length ? offsets[next]! : buffer.length;
      try {
        const candidate = decompress(buffer.subarray(start, end));
        if (end === buffer.length) {
          const tail = candidate.toString("utf8");
          if (!tail.endsWith("\n") || !linesAreJson(tail)) break;
        }
        decoded = candidate;
        break;
      } catch {
        if (next >= offsets.length) break;
        next += 1;
      }
    }
    if (decoded === undefined) break;
    text += decoded.toString("utf8");
    consumedBytes = end;
    index = next;
  }
  return { text, consumedBytes };
}

/** Prompt sources that are the user's (or the Bot's) own words; the rest (`time-context`, `runtime-context`, ...) is injected context. */
const USER_SOURCES = new Set(["user", "bot"]);
const NOTICE_SOURCES = new Set(["agent-message", "subagent-settled"]);

export const mapDshRecord: RecordMapper = (builder, value, fallbackKey) => {
  const key = typeof value.seq === "number" ? `s${value.seq}` : fallbackKey;
  const at = isoTime(value.time);
  const data = record(value.data) ?? {};
  switch (value.type) {
    case "user/message": {
      const source = str(record(data.source)?.kind) ?? "user";
      const text = blockText(data.content);
      if (!text) return;
      if (USER_SOURCES.has(source)) builder.user(key, text, at, str(data.id));
      else if (NOTICE_SOURCES.has(source)) builder.notice(key, text, at);
      return;
    }
    case "assistant/message": {
      const message = record(data.message) ?? data;
      const content = message.content;
      if (!Array.isArray(content)) return;
      content.forEach((block, index) => {
        const part = record(block);
        if (!part) return;
        if (part.type === "text" && typeof part.text === "string") builder.assistant(key, part.text, at, index);
        else if (part.type === "reasoning" && typeof part.text === "string") builder.reasoning(key, part.text, at, index);
        else if ((part.type === "tool-call" || part.type === "toolCall" || part.type === "tool_call") && typeof part.name === "string") {
          builder.toolCall(key, str(part.id), part.name, maybeJson(part.arguments ?? part.input), at, index);
        }
      });
      return;
    }
    case "tool/result": {
      const message = record(data.message) ?? data;
      const callId = str(message.toolCallId) ?? str(data.callId);
      builder.toolResult(key, callId, blockText(message.content, ["text"], 8192) ?? "", message.isError === true, at);
      return;
    }
    case "turn/start":
      builder.turnStarted();
      return;
    case "turn/end": {
      const kind = str(record(data.reason)?.kind);
      if (kind === "aborted" || kind === "interrupted" || kind === "cancelled") builder.notice(key, "Turn stopped.", at, "warning");
      if (kind === "error" || kind === "failed") builder.error(key, str(record(data.reason)?.message) ?? "The turn ended with an error.", at);
      builder.turnEnded(key, kind === "completed" ? "completed" : kind === "error" || kind === "failed" ? "error"
        : kind === "aborted" || kind === "interrupted" || kind === "cancelled" ? "aborted" : "unknown");
      return;
    }
    case "session/title": {
      const title = str(data.title)?.trim();
      if (title) builder.title = title.slice(0, 512);
      return;
    }
  }
};
