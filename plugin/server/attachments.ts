import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ProviderContent } from "@getpaseo/plugin/server/provider";

/**
 * Pictures and uploaded files in a Paseo message, for an agent that only takes typed text.
 *
 * A picture arrives as base64; it is written to a private file on this machine and the message gets a line
 * `[Image: <path>]` that the agent opens itself (Claude Code, Codex and Cursor read image files by path). An uploaded
 * file already has a path and gets `[File: <path>]`. Files older than {@link KEEP_MS} are removed on the next write.
 */
const IMAGE_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const KEEP_MS = 7 * 24 * 60 * 60_000;

export function attachmentDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "paseo-herdr", "attachments");
}

/** Lines this module adds, and the marker a transcript reader writes for a picture block. */
const ATTACHMENT_LINE = /^\[(?:Image|File): .+\]$|^\[Image attached\]$|^\[Image #\d+\]$/;

/** A user message's text without attachment lines, whitespace-collapsed: how a sent prompt is matched to its transcript row. */
export function promptMatchText(text: string): string {
  return text.split("\n").filter((line) => !ATTACHMENT_LINE.test(line.trim())).join("\n").replace(/\s+/g, " ").trim();
}

export function hasAttachments(content: readonly ProviderContent[]): boolean {
  return content.some((part) => part.type === "image" || part.type === "uploaded_file");
}

export type PromptText = { ok: true; text: string; files: string[] } | { ok: false; error: string };

/**
 * Copies a file on this machine to the machine the agent runs on, under `name`, and returns its path there. Given for an
 * agent on another Herdr machine, which can't open a path on this one.
 */
export type CopyToAgent = (localPath: string, name: string) => Promise<string>;

/** A file name that is safe in a shell command on the other machine: letters, digits, `.`, `_` and `-` only. */
export function remoteFileName(now: number, original: string): string {
  const base = original.split(/[\\/]/).pop() ?? "";
  const safe = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+/, "").slice(-80);
  return `${now}-${randomUUID().slice(0, 8)}${safe ? `-${safe}` : ""}`;
}

/** Largest uploaded file copied to another machine. */
const MAX_COPY_BYTES = 50 * 1024 * 1024;

/**
 * The text to type for a message: its text parts, then one line per picture or uploaded file. With `copy`, every
 * picture and file is first copied to the agent's machine and the line names the copy there.
 */
export async function promptText(content: readonly ProviderContent[], dir = attachmentDir(), now = Date.now(), copy?: CopyToAgent): Promise<PromptText> {
  const texts: string[] = [];
  const lines: string[] = [];
  const files: string[] = [];
  for (const part of content) {
    if (part.type === "text") texts.push(part.text);
    else if (part.type === "image") {
      const ext = IMAGE_TYPES[part.mimeType.toLowerCase()];
      if (!ext) return { ok: false, error: `Pictures of type ${part.mimeType} cannot be sent; use PNG, JPEG, GIF or WebP` };
      const bytes = Buffer.from(part.data, "base64");
      if (!bytes.length) return { ok: false, error: "The picture is empty" };
      if (bytes.length > MAX_IMAGE_BYTES) return { ok: false, error: "The picture is larger than 20 MB" };
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${now}-${randomUUID().slice(0, 8)}.${ext}`);
      await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
      files.push(path);
      const shown = copy ? await copied(copy, path, basename(path)) : { path };
      if ("error" in shown) return { ok: false, error: shown.error };
      lines.push(`[Image: ${shown.path}]`);
    } else if (part.type === "uploaded_file") {
      if (!part.path || /[\n\r]/.test(part.path)) return { ok: false, error: "The uploaded file has no usable path" };
      let shown: { path: string } | { error: string } = { path: part.path };
      if (copy) {
        const size = await stat(part.path).then((info) => info.size, () => -1);
        if (size < 0) return { ok: false, error: "The uploaded file could not be read on the Paseo machine" };
        if (size > MAX_COPY_BYTES) return { ok: false, error: "Files larger than 50 MB can't be sent to an agent on another machine" };
        shown = await copied(copy, part.path, remoteFileName(now, part.fileName || part.path));
      }
      if ("error" in shown) return { ok: false, error: shown.error };
      lines.push(`[File: ${shown.path}]`);
    } else {
      return { ok: false, error: "Only text, pictures and uploaded files can be sent to a Herdr agent" };
    }
  }
  if (files.length) void prune(dir, now);
  const text = texts.join("\n");
  return { ok: true, files, text: lines.length ? (text.trim() ? `${text}\n\n${lines.join("\n")}` : lines.join("\n")) : text };
}

async function copied(copy: CopyToAgent, path: string, name: string): Promise<{ path: string } | { error: string }> {
  try {
    const there = await copy(path, name);
    if (!there || /[\n\r]/.test(there)) return { error: "Copying the file to the agent's machine gave no usable path" };
    return { path: there };
  } catch (error) {
    return { error: `The file could not be copied to the agent's machine: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function prune(dir: string, now: number): Promise<void> {
  try {
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      try { if (now - (await stat(path)).mtimeMs > KEEP_MS) await unlink(path); } catch { /* gone or busy */ }
    }
  } catch { /* nothing to prune */ }
}
