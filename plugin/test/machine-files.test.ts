import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { promptText, remoteFileName } from "../server/attachments.js";
import { copyToMachine, remoteCopyScript, type SshRun } from "../server/herdr/machine-files.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "herdr-copy-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Runs the remote command with a local `sh`, HOME set to a temporary "other machine". */
const localSsh = (home: string): SshRun => async (args, input) => {
  const command = args.at(-1)!;
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk as Buffer));
  try {
    const stdout = execFileSync("sh", ["-c", command], { input: Buffer.concat(chunks), env: { PATH: process.env.PATH, HOME: home } }).toString();
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    return { code: 1, stdout: "", stderr: String((error as { stderr?: Buffer }).stderr ?? error) };
  }
};

describe("copyToMachine", () => {
  it("writes the file owner-only under ~/.cache/paseo-herdr/attachments there and returns its full path", async () => {
    const home = temp();
    const source = join(temp(), "pic.png");
    writeFileSync(source, "picture bytes");
    const path = await copyToMachine("forwork", source, "1-abc.png", localSsh(home));
    expect(path).toBe(join(home, ".cache/paseo-herdr/attachments/1-abc.png"));
    expect(readFileSync(path, "utf8")).toBe("picture bytes");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".cache/paseo-herdr/attachments")).mode & 0o777).toBe(0o700);
  });

  it("passes the target after -- and reports ssh's error", async () => {
    const source = join(temp(), "f");
    writeFileSync(source, "x");
    let seen: string[] = [];
    const failing: SshRun = async (args) => { seen = args; return { code: 255, stdout: "", stderr: "Permission denied (publickey)." }; };
    await expect(copyToMachine("forwork", source, "a.png", failing)).rejects.toThrow(/ssh forwork failed: Permission denied/);
    expect(seen.slice(-3, -1)).toEqual(["--", "forwork"]);
    expect(seen).toContain("BatchMode=yes");
  });

  it("refuses an option-like target and an unsafe name before running anything", async () => {
    const never: SshRun = async () => { throw new Error("ran"); };
    await expect(copyToMachine("-oProxyCommand=x", "/dev/null", "a.png", never)).rejects.toThrow(/not a usable SSH target/);
    expect(() => remoteCopyScript("a'b.png")).toThrow(/Unsafe/);
    expect(() => remoteCopyScript("../x")).toThrow(/Unsafe/);
  });
});

describe("promptText for an agent on another machine", () => {
  it("copies a picture and an uploaded file, and names the copies", async () => {
    const upload = join(temp(), "report final.pdf");
    writeFileSync(upload, "pdf");
    const copies: [string, string][] = [];
    const result = await promptText([
      { type: "text", text: "look" },
      { type: "image", data: PNG, mimeType: "image/png" },
      { type: "uploaded_file", id: "f1", fileName: "report final.pdf", mimeType: "application/pdf", size: 3, path: upload },
    ], join(temp(), "att"), 7, async (local, name) => { copies.push([local, name]); return `/home/u/.cache/paseo-herdr/attachments/${name}`; });
    if (!result.ok) throw new Error(result.error);
    expect(copies).toHaveLength(2);
    expect(copies[0]![1]).toMatch(/^7-[0-9a-f]{8}\.png$/);
    expect(copies[1]).toEqual([upload, expect.stringMatching(/^7-[0-9a-f]{8}-report_final\.pdf$/)]);
    expect(result.text).toBe(`look\n\n[Image: /home/u/.cache/paseo-herdr/attachments/${copies[0]![1]}]\n[File: /home/u/.cache/paseo-herdr/attachments/${copies[1]![1]}]`);
  });

  it("refuses the message when a copy fails", async () => {
    const result = await promptText([{ type: "image", data: PNG, mimeType: "image/png" }], join(temp(), "att"), 1, async () => { throw new Error("ssh forwork failed"); });
    expect(result).toEqual({ ok: false, error: "The file could not be copied to the agent's machine: ssh forwork failed" });
  });

  it("makes shell-safe remote names", () => {
    expect(remoteFileName(5, "C:\\Users\\me\\My $file;rm.png")).toMatch(/^5-[0-9a-f]{8}-My_file_rm\.png$/);
    expect(remoteFileName(5, "/x/.hidden")).toMatch(/^5-[0-9a-f]{8}-hidden$/);
  });
});
