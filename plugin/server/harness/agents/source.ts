import { open } from "node:fs/promises";
import { decodeDshFrames } from "./dsh.js";
import { record, type Row } from "./timeline.js";

/**
 * Incremental readers of one append-only transcript file. Each `read()` returns the records appended since the last
 * call, keyed by their line number (stable while the file only grows). A file that shrinks, is replaced (another inode)
 * or whose first line changes reports `reset`: the caller starts over and must not reuse row ids from the old reading.
 */
export interface SourceRead {
  records: { value: Row; key: string }[];
  /** The file was rewritten or replaced since the last read; `records` start from its beginning. */
  reset: boolean;
  /**
   * `records` are the whole current document, not an increment: the caller rebuilds its rows from them under the same
   * ids (the source keys rows so that unchanged content keeps its key). Unset for append-only sources.
   */
  whole?: boolean;
  exists: boolean;
  updatedAt?: string;
}

export interface RecordSource {
  read(signal?: AbortSignal): Promise<SourceRead>;
}

/** Bytes read per call; a longer backlog is read over several snapshots. */
const MAX_READ_BYTES = 32 * 1024 * 1024;
const CHUNK = 1024 * 1024;

function parseLine(line: string): Row | undefined {
  if (!line.trim()) return undefined;
  try { return record(JSON.parse(line)); } catch { return undefined; }
}

abstract class TailBase implements RecordSource {
  protected offset = 0;
  protected line = 0;
  private identity = "";
  private head = Buffer.alloc(0);

  constructor(readonly path: string) {}

  protected restart(): void {
    this.offset = 0;
    this.line = 0;
    this.head = Buffer.alloc(0);
    this.onRestart();
  }

  protected abstract onRestart(): void;
  protected abstract consume(bytes: Buffer, final: boolean, out: SourceRead["records"]): number;

  async read(signal?: AbortSignal): Promise<SourceRead> {
    const file = await open(this.path, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (!file) {
      const reset = this.identity !== "";
      if (reset) this.restart();
      this.identity = "";
      return { records: [], reset, exists: false };
    }
    try {
      const stat = await file.stat();
      const identity = `${stat.dev}:${stat.ino}`;
      let reset = (this.identity !== "" && this.identity !== identity) || stat.size < this.offset;
      if (!reset && this.head.length) {
        const prefix = Buffer.alloc(this.head.length);
        const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
        reset = bytesRead !== prefix.length || !prefix.equals(this.head);
      }
      if (reset) this.restart();
      this.identity = identity;
      const records: SourceRead["records"] = [];
      const end = Math.min(stat.size, this.offset + MAX_READ_BYTES);
      if (end > this.offset) {
        const bytes = Buffer.alloc(end - this.offset);
        let filled = 0;
        while (filled < bytes.length) {
          signal?.throwIfAborted();
          const { bytesRead } = await file.read(bytes, filled, Math.min(CHUNK, bytes.length - filled), this.offset + filled);
          if (!bytesRead) break;
          filled += bytesRead;
        }
        const start = this.offset;
        const used = this.consume(bytes.subarray(0, filled), end === stat.size, records);
        this.offset += used;
        if (!this.head.length && used > 0 && start === 0) this.head = Buffer.from(bytes.subarray(0, Math.min(used, 256)));
      }
      return { records, reset, exists: true, updatedAt: stat.mtime.toISOString() };
    } finally {
      await file.close();
    }
  }
}

/** A JSONL file. Only newline-terminated lines are consumed: a partial last line waits for the next read. */
export class JsonlTail extends TailBase {
  protected onRestart(): void {}

  protected consume(bytes: Buffer, _final: boolean, out: SourceRead["records"]): number {
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      this.line++;
      const value = parseLine(bytes.toString("utf8", start, end).replace(/\r$/, ""));
      if (value) out.push({ value, key: `L${this.line}` });
      start = end + 1;
    }
    return start;
  }
}

/** A file of concatenated zstd frames whose decoded text is JSONL (DSH). A partial last frame waits for the next read. */
export class ZstdJsonlTail extends TailBase {
  private pending = "";

  protected onRestart(): void {
    this.pending = "";
  }

  protected consume(bytes: Buffer, _final: boolean, out: SourceRead["records"]): number {
    const { text, consumedBytes } = decodeDshFrames(bytes);
    const lines = (this.pending + text).split("\n");
    this.pending = lines.pop() ?? "";
    for (const line of lines) {
      this.line++;
      const value = parseLine(line);
      if (value) out.push({ value, key: `L${this.line}` });
    }
    return consumedBytes;
  }
}

/** Largest document {@link JsonlDocument} reads whole; a bigger file is refused with an error the reader shows. */
const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;

/**
 * A JSONL file its writer rewrites in place rather than appends to (Cursor CLI drops the trailing `turn_ended` line when
 * the next turn starts and writes the new prompt over it, keeping the inode). Each read after a change returns every
 * record of the file, marked `whole`, keyed by line number; the mapper gives rows ids that do not depend on line numbers.
 * An unchanged file (same inode, size and mtime) returns no records.
 */
export class JsonlDocument implements RecordSource {
  private seen = "";

  constructor(readonly path: string) {}

  async read(signal?: AbortSignal): Promise<SourceRead> {
    const file = await open(this.path, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (!file) {
      this.seen = "";
      return { records: [], reset: false, exists: false };
    }
    try {
      const stat = await file.stat();
      const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      const updatedAt = stat.mtime.toISOString();
      if (version === this.seen) return { records: [], reset: false, exists: true, updatedAt };
      if (stat.size > MAX_DOCUMENT_BYTES) throw new Error(`the transcript is larger than ${MAX_DOCUMENT_BYTES / 1024 / 1024} MiB`);
      signal?.throwIfAborted();
      const text = (await file.readFile()).toString("utf8");
      const records: SourceRead["records"] = [];
      // A last line without its newline may be half written: it waits for the next read.
      const lines = text.split("\n");
      lines.pop();
      lines.forEach((line, index) => {
        const value = parseLine(line.replace(/\r$/, ""));
        if (value) records.push({ value, key: `L${index + 1}` });
      });
      this.seen = version;
      return { records, reset: false, whole: true, exists: true, updatedAt };
    } finally {
      await file.close();
    }
  }
}
