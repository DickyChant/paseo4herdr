import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";

/**
 * Copying a picture or file from a Paseo message to an agent on another Herdr machine. Herdr's CLI forwards API requests
 * only, with no file transfer, so the file goes over the machine's own SSH target (`herdr machine list`), with the
 * daemon's SSH setup (keys, agent, Kerberos). It lands in `~/.cache/paseo-herdr/attachments` there, owner-only; copies
 * older than a week are removed on each copy.
 */

export const REMOTE_ATTACHMENT_DIR = ".cache/paseo-herdr/attachments";
const KEEP_DAYS = 7;
const COPY_TIMEOUT_MS = 60_000;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/;

/** The command run on the other machine: write stdin to `name` (via a temporary name), then print the full path. */
export function remoteCopyScript(name: string): string {
  if (!SAFE_NAME.test(name)) throw new Error(`Unsafe file name ${JSON.stringify(name)}`);
  const script = `umask 077; d="$HOME/${REMOTE_ATTACHMENT_DIR}"; mkdir -p "$d" && cat > "$d/.${name}.part" `
    + `&& mv -f "$d/.${name}.part" "$d/${name}" && { find "$d" -type f -mtime +${KEEP_DAYS} -delete 2>/dev/null; printf "%s\\n" "$d/${name}"; }`;
  // Through /bin/sh whatever the login shell is (tcsh on some hosts); the script has no single quotes.
  return `exec /bin/sh -c '${script}'`;
}

export interface SshRun {
  (args: string[], input: NodeJS.ReadableStream, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

export const spawnSsh: SshRun = (args, input, timeoutMs) => new Promise((resolve, reject) => {
  const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const timer = setTimeout(() => { child.kill("SIGTERM"); }, timeoutMs);
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { clearTimeout(timer); reject(error); });
  child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  input.on("error", (error) => { child.kill("SIGTERM"); reject(error); });
  child.stdin.on("error", () => { /* the close handler reports the failure */ });
  input.pipe(child.stdin);
});

/** Copy `localPath` to `target` (an SSH destination) as `name`; resolves to the full path there. */
export async function copyToMachine(target: string, localPath: string, name: string, run: SshRun = spawnSsh): Promise<string> {
  if (!target || /^-|\s/.test(target)) throw new Error(`"${target}" is not a usable SSH target`);
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "LogLevel=ERROR", "--", target, remoteCopyScript(name)];
  const input = createReadStream(localPath);
  input.on("error", () => { /* reported through the ssh run */ });
  let result: Awaited<ReturnType<SshRun>>;
  try { result = await run(args, input, COPY_TIMEOUT_MS); } finally { input.destroy(); }
  if (result.code !== 0) {
    const reason = result.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300);
    throw new Error(`ssh ${target} failed${reason ? `: ${reason}` : ` (exit ${result.code ?? "timeout"})`}`);
  }
  const path = result.stdout.trim().split("\n").pop() ?? "";
  if (!path.startsWith("/") || !path.endsWith(`/${name}`)) throw new Error(`ssh ${target} did not report where the file went`);
  return path;
}
