import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasAttachments, promptMatchText, promptText } from "../server/attachments.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
const dirs: string[] = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), "herdr-att-")); dirs.push(d); return join(d, "attachments"); };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("promptText", () => {
  it("keeps plain text as it was", async () => {
    expect(await promptText([{ type: "text", text: "hello" }, { type: "text", text: "there" }], dir())).toEqual({ ok: true, text: "hello\nthere", files: [] });
  });

  it("writes a picture to a private file and names it in the message", async () => {
    const result = await promptText([{ type: "text", text: "what is this?" }, { type: "image", data: PNG, mimeType: "image/png" }], dir());
    if (!result.ok) throw new Error(result.error);
    expect(result.files).toHaveLength(1);
    const path = result.files[0]!;
    expect(result.text).toBe(`what is this?\n\n[Image: ${path}]`);
    expect(readFileSync(path).toString("base64")).toBe(PNG);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(path.endsWith(".png")).toBe(true);
  });

  it("sends a picture alone", async () => {
    const result = await promptText([{ type: "image", data: PNG, mimeType: "image/jpeg" }], dir());
    expect(result.ok && result.text).toMatch(/^\[Image: .+\.jpg\]$/);
  });

  it("names an uploaded file by its path", async () => {
    const result = await promptText([{ type: "text", text: "read it" }, { type: "uploaded_file", id: "f1", fileName: "a.pdf", mimeType: "application/pdf", size: 3, path: "/tmp/a.pdf" }], dir());
    expect(result).toEqual({ ok: true, text: "read it\n\n[File: /tmp/a.pdf]", files: [] });
  });

  it("refuses unknown picture types, empty pictures and other attachments", async () => {
    expect((await promptText([{ type: "image", data: PNG, mimeType: "image/tiff" }], dir())).ok).toBe(false);
    expect((await promptText([{ type: "image", data: "", mimeType: "image/png" }], dir())).ok).toBe(false);
    expect((await promptText([{ type: "github_issue", mimeType: "application/github-issue", number: 1, title: "t", url: "u" }], dir())).ok).toBe(false);
  });
});

describe("promptMatchText", () => {
  it("matches a sent prompt with picture lines to the transcript row the agent writes", () => {
    const sent = "what is this?\n\n[Image: /home/u/.cache/paseo-herdr/attachments/1-ab.png]";
    expect(promptMatchText(sent)).toBe(promptMatchText("what is this?\n[Image attached]"));
    expect(promptMatchText(sent)).toBe(promptMatchText("what is this? [Image #1]".replace(" [", "\n[")));
    expect(promptMatchText(sent)).toBe(promptMatchText(sent));
    expect(promptMatchText("a  b\r\nc")).toBe("a b c");
  });
});

describe("hasAttachments", () => {
  it("is true only for pictures and uploaded files", () => {
    expect(hasAttachments([{ type: "text", text: "x" }])).toBe(false);
    expect(hasAttachments([{ type: "image", data: PNG, mimeType: "image/png" }])).toBe(true);
  });
});
