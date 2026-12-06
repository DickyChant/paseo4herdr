import { open, stat } from "node:fs/promises";
import { record, type Row } from "./timeline.js";
import { JsonlDocument, type RecordSource, type SourceRead } from "./source.js";

/**
 * Cursor CLI's chat store, `~/.cursor/chats/<md5(cwd)>/<chat id>/store.db`: a SQLite database (WAL mode, held open by
 * the running `cursor-agent`) with two tables, `meta` (key `0`: hex-encoded JSON with `latestRootBlobId`) and `blobs`
 * (`id` = SHA-256 of `data`). The root blob is a protobuf message whose repeated field 1 lists the conversation's
 * message blob ids in order; each message blob is JSON in the AI SDK shape: `{role: "system"|"user"|"assistant"|"tool",
 * content}` with `text`, `reasoning`, `tool-call` (`toolCallId`, `toolName`, `args`) and `tool-result` (`toolCallId`,
 * `result`) parts. Unlike the JSONL transcript Cursor also writes, it holds tool results.
 *
 * The store is opened read-only (`node:sqlite`, Node 22.13 or later) and read whole after each change. Where it cannot be
 * read (older Node, a locked or unrecognised store), the JSONL transcript is read instead, without tool results. The
 * transcript's trailing `turn_ended` line, which the store does not record, is appended either way.
 */

interface SqliteDatabase {
  prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined };
  close(): void;
}
type SqliteModule = { DatabaseSync: new (path: string, options: { readOnly: boolean }) => SqliteDatabase };

let sqlite: Promise<SqliteModule | null> | undefined;
/** `node:sqlite`, or null on a Node without it. The specifier is built so the bundler and older type packages leave it alone. */
function loadSqlite(): Promise<SqliteModule | null> {
  sqlite ??= import(["node", "sqlite"].join(":")).then((module) => module as SqliteModule, () => null);
  return sqlite;
}

function varint(bytes: Uint8Array, at: number): [number, number] {
  let value = 0;
  let shift = 0;
  for (;;) {
    if (at >= bytes.length) throw new Error("truncated varint");
    const byte = bytes[at++]!;
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (byte < 0x80) return [value, at];
    if (shift > 63) throw new Error("bad varint");
  }
}

/** The ids (hex) listed in field 1 of a root blob, in order. Throws on anything that is not a protobuf message. */
export function cursorRootMessageIds(root: Uint8Array): string[] {
  const ids: string[] = [];
  for (let at = 0; at < root.length;) {
    let key: number;
    [key, at] = varint(root, at);
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) [, at] = varint(root, at);
    else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else if (wire === 2) {
      let length: number;
      [length, at] = varint(root, at);
      if (at + length > root.length) throw new Error("truncated field");
      if (field === 1 && length === 32) ids.push(Buffer.from(root.subarray(at, at + length)).toString("hex"));
      at += length;
    } else throw new Error(`unsupported wire type ${wire}`);
  }
  return ids;
}

/** The conversation's messages from a store, in order; throws when the store is not in the expected shape. */
export function readCursorStore(db: SqliteDatabase, cache: Map<string, Row | null>): { id: string; message: Row }[] {
  const metaValue = db.prepare("SELECT value FROM meta WHERE key = ?").get("0")?.value;
  if (typeof metaValue !== "string") throw new Error("no chat metadata");
  const meta = record(JSON.parse(/^[0-9a-f]+$/i.test(metaValue) ? Buffer.from(metaValue, "hex").toString("utf8") : metaValue));
  const rootId = typeof meta?.latestRootBlobId === "string" ? meta.latestRootBlobId : undefined;
  if (!rootId) throw new Error("no conversation root");
  const blob = db.prepare("SELECT data FROM blobs WHERE id = ?");
  const root = blob.get(rootId)?.data;
  if (!(root instanceof Uint8Array)) throw new Error("conversation root missing");
  const messages: { id: string; message: Row }[] = [];
  for (const id of cursorRootMessageIds(root)) {
    if (!cache.has(id)) {
      // Blobs are content-addressed: one parsed once never changes.
      const data = blob.get(id)?.data;
      let message: Row | null = null;
      if (data instanceof Uint8Array) {
        try { message = record(JSON.parse(Buffer.from(data).toString("utf8"))) ?? null; } catch { /* not a message blob */ }
      }
      cache.set(id, message);
      if (cache.size > 20_000) cache.delete(cache.keys().next().value!);
    }
    const message = cache.get(id);
    if (message && typeof message.role === "string") messages.push({ id, message });
  }
  return messages;
}

/** The last JSONL record of the transcript if it is a `turn_ended` line. */
async function trailingTurnEnd(path: string): Promise<Row | undefined> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return undefined;
  try {
    const size = (await file.stat()).size;
    const length = Math.min(size, 4096);
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n").filter((line) => line.trim());
    const last = lines.at(-1);
    if (!last) return undefined;
    const value = record(JSON.parse(last));
    return value?.type === "turn_ended" ? value : undefined;
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

async function version(path: string): Promise<string> {
  try { const info = await stat(path); return `${info.ino}:${info.size}:${info.mtimeMs}`; } catch { return "-"; }
}

/** Cursor's chat, from `store.db` when it can be read, else from the JSONL transcript. Every read is the whole chat. */
export class CursorChatSource implements RecordSource {
  private seen = "";
  private readonly cache = new Map<string, Row | null>();
  private readonly transcript: JsonlDocument;
  /** Why the store is not used, once it failed; the transcript is read instead. */
  storeProblem?: string;
  /** The store was read once: later failures (a lock while Cursor writes) keep its rows instead of switching source. */
  private storeWorked = false;

  constructor(readonly storePath: string, readonly transcriptPath: string) {
    this.transcript = new JsonlDocument(transcriptPath);
  }

  async read(signal?: AbortSignal): Promise<SourceRead> {
    const module = await loadSqlite();
    if (!module) {
      this.storeProblem = "node:sqlite is not available on this Node";
      return this.transcript.read(signal);
    }
    const current = (await Promise.all([this.storePath, `${this.storePath}-wal`, this.transcriptPath].map(version))).join("|");
    if (current.startsWith("-|")) {
      // No store (yet): the transcript, if any.
      return this.transcript.read(signal);
    }
    if (current === this.seen) return { records: [], reset: false, exists: true };
    signal?.throwIfAborted();
    let messages: { id: string; message: Row }[];
    try {
      const db = new module.DatabaseSync(this.storePath, { readOnly: true });
      try { messages = readCursorStore(db, this.cache); } finally { db.close(); }
    } catch (error) {
      this.storeProblem = error instanceof Error ? error.message : String(error);
      // Rows keyed by store blob ids are already shown: wait for the next change rather than switch row ids.
      if (this.storeWorked) return { records: [], reset: false, exists: true };
      return this.transcript.read(signal);
    }
    this.storeProblem = undefined;
    this.storeWorked = true;
    this.seen = current;
    const seenIds = new Map<string, number>();
    const records: SourceRead["records"] = messages.map(({ id, message }) => {
      const count = seenIds.get(id) ?? 0;
      seenIds.set(id, count + 1);
      return { value: message, key: `b${id.slice(0, 16)}${count ? `.${count}` : ""}` };
    });
    const end = await trailingTurnEnd(this.transcriptPath);
    if (end) records.push({ value: end, key: `${records.at(-1)?.key ?? "b"}e` });
    let updatedAt: string | undefined;
    try { updatedAt = (await stat(`${this.storePath}-wal`).catch(() => stat(this.storePath))).mtime.toISOString(); } catch { /* none */ }
    return { records, reset: false, whole: true, exists: true, ...(updatedAt ? { updatedAt } : {}) };
  }
}
