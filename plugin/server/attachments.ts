import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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

/** The text to type for a message: its text parts, then one line per picture or uploaded file. */
export async function promptText(content: readonly ProviderContent[], dir = attachmentDir(), now = Date.now()): Promise<PromptText> {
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
      lines.push(`[Image: ${path}]`);
    } else if (part.type === "uploaded_file") {
      if (!part.path || /[\n\r]/.test(part.path)) return { ok: false, error: "The uploaded file has no usable path" };
      lines.push(`[File: ${part.path}]`);
    } else {
      return { ok: false, error: "Only text, pictures and uploaded files can be sent to a Herdr agent" };
    }
  }
  if (files.length) void prune(dir, now);
  const text = texts.join("\n");
  return { ok: true, files, text: lines.length ? (text.trim() ? `${text}\n\n${lines.join("\n")}` : lines.join("\n")) : text };
}

async function prune(dir: string, now: number): Promise<void> {
  try {
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      try { if (now - (await stat(path)).mtimeMs > KEEP_MS) await unlink(path); } catch { /* gone or busy */ }
    }
  } catch { /* nothing to prune */ }
}
