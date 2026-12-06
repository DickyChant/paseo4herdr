import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { z } from "zod";
import { HerdrError, type HerdrSubscription, type SubscriptionEventEnvelope } from "./client.js";
import type { HerdrRequestFn } from "../harness/types.js";

/**
 * Seam 4: Herdr on the user's other machines. Herdr's socket has no machine parameter; a saved SSH machine
 * (`herdr machine list`) is reached only through the CLI, `herdr --machine <id> <command>`, which forwards one API request
 * over SSH and prints Herdr's JSON reply. This module turns socket-style requests into those commands, so the neutral
 * session code keeps calling `request(method, params)` and never learns which machine it talks to.
 *
 * Forwarding never installs, starts or restarts a remote Herdr server (Herdr's own contract), and only the methods in
 * {@link REMOTE_METHODS} are translated: anything else, including `pane.send_text` (shell input) and every create or
 * close, is refused before a command runs.
 */

/** Result of one `herdr` CLI run. `code` is null when the process was killed (timeout or abort). */
export interface CliResult { code: number | null; stdout: string; stderr: string }

/** Runs `herdr <args>` without a shell. Tests replace it with a fake; nothing else spawns the CLI. */
export type HerdrCliRunner = (args: readonly string[], options: { timeoutMs: number; signal?: AbortSignal }) => Promise<CliResult>;

/** Longest one forwarded read waits; past it the machine counts as slow for that call. */
export const REMOTE_READ_TIMEOUT_MS = 10_000;
/** `agent prompt` waits longer, like the socket's prompt timeout; a timeout is an uncertain delivery, never resent. */
export const REMOTE_PROMPT_TIMEOUT_MS = 15_000;
/** Output larger than this is cut off by the runner (a pane read is the largest reply). */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** The real runner: the absolute `herdr` path from `findHerdr`, `execFile` (no shell), killed at the deadline or on abort. */
export function execHerdrRunner(findHerdr: () => Promise<string | null>): HerdrCliRunner {
  return async (args, { timeoutMs, signal }) => {
    const herdr = await findHerdr();
    if (!herdr) throw new Error("The herdr command was not found on the Paseo daemon's PATH, so other machines can't be reached");
    return new Promise<CliResult>((resolve, reject) => {
      if (signal?.aborted) { reject(new HerdrError("aborted", "herdr request aborted")); return; }
      execFile(herdr, [...args], { timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8", signal, windowsHide: true }, (error, stdout, stderr) => {
        if (!error) { resolve({ code: 0, stdout, stderr }); return; }
        const failure = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string | null };
        if (failure.name === "AbortError") { reject(new HerdrError("aborted", "herdr request aborted")); return; }
        if (failure.killed || failure.signal) { reject(new Error(`No answer within ${timeoutMs / 1000} s (herdr ${commandName(args)})`)); return; }
        if (typeof failure.code === "number") { resolve({ code: failure.code, stdout, stderr }); return; }
        reject(error);
      });
    });
  };
}

/** `agent list`, `api snapshot`: the command without `--machine <id>` and without its operands, for messages. */
function commandName(args: readonly string[]): string {
  const rest = args[0] === "--machine" ? args.slice(2) : args;
  return rest.slice(0, 2).join(" ");
}

/** A saved SSH machine as `herdr machine list --json` reports it. */
export const SavedMachineSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  target: z.string().nullish(),
  session: z.string().nullish(),
  enabled: z.boolean().default(true),
});
export type SavedMachine = z.infer<typeof SavedMachineSchema>;

/** `herdr machine list --json`: local and instant (no SSH). Throws when the CLI fails or prints something else. */
export async function listSavedMachines(run: HerdrCliRunner, signal?: AbortSignal): Promise<SavedMachine[]> {
  const result = await run(["machine", "list", "--json"], { timeoutMs: 5000, signal });
  if (result.code !== 0) throw new Error(cliErrorText(result) || `herdr machine list exited with ${result.code}`);
  let parsed: unknown;
  try { parsed = JSON.parse(result.stdout); } catch { throw new Error("herdr machine list --json printed something that is not JSON"); }
  return z.array(SavedMachineSchema).parse(parsed);
}

/** The text of a failed run: Herdr's JSON error message when there is one, else the first lines of stderr. */
function cliErrorText(result: CliResult): string {
  const error = jsonError(result.stderr) ?? jsonError(result.stdout);
  if (error) return error.message;
  return result.stderr.trim().split("\n").slice(0, 3).join(" ").slice(0, 300);
}

function jsonError(text: string): HerdrError | null {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as { error?: { code?: unknown; message?: unknown } };
      if (parsed.error && typeof parsed.error.code === "string") return new HerdrError(parsed.error.code, typeof parsed.error.message === "string" ? parsed.error.message : parsed.error.code);
    } catch { /* not JSON */ }
  }
  return null;
}

/** The `result` of a JSON envelope on stdout; a JSON error (stdout or stderr) becomes the `HerdrError` the socket client would raise. */
function envelopeResult(result: CliResult, what: string): unknown {
  if (result.code !== 0) {
    const error = jsonError(result.stderr) ?? jsonError(result.stdout);
    if (error) throw error;
    throw new Error(`herdr ${what} on the remote machine failed: ${cliErrorText(result) || `exit status ${result.code}`}`);
  }
  let parsed: { result?: unknown; error?: { code: string; message: string } };
  try { parsed = JSON.parse(result.stdout.trim()); } catch { throw new Error(`herdr ${what} printed something that is not JSON`); }
  if (parsed.error) throw new HerdrError(parsed.error.code, parsed.error.message);
  return parsed.result;
}

const str = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value) throw new HerdrError("invalid_params", `${name} is required`);
  return value;
};

/** Pane read sources the CLI accepts. */
const READ_SOURCES = new Set(["visible", "recent", "recent-unwrapped", "detection"]);

/**
 * The socket methods this plugin sends that have a forwarded CLI form. Reads, plus the two writes a Generic chat needs:
 * `agent.prompt` and `pane.send_keys` (Stop). Everything else is refused before anything runs.
 */
export const REMOTE_METHODS = ["agent.list", "agent.get", "pane.list", "pane.process_info", "pane.read", "workspace.list", "tab.list", "api.snapshot", "agent.prompt", "pane.send_keys"] as const;

/** A request for one saved machine: `request(method, params)` like the socket client, run as `herdr --machine <id> …`. */
export function machineRequest(run: HerdrCliRunner, machineId: string): HerdrRequestFn {
  // The id becomes an argument of `--machine`; one that starts like an option would be read as one.
  if (!machineId || /^[-\s]/.test(machineId)) throw new HerdrError("invalid_params", `"${machineId}" is not a saved machine id`);
  const forward = async (args: string[], what: string, signal: AbortSignal | undefined, timeoutMs = REMOTE_READ_TIMEOUT_MS) =>
    run(["--machine", machineId, ...args], { timeoutMs, signal });
  const json = async (args: string[], what: string, signal: AbortSignal | undefined, timeoutMs?: number) =>
    envelopeResult(await forward(args, what, signal, timeoutMs), what);
  const snapshotPart = async <K extends "workspaces" | "tabs" | "panes">(key: K, type: string, signal?: AbortSignal) => {
    const snapshot = SnapshotSchema.parse(await json(["api", "snapshot"], "api snapshot", signal)).snapshot;
    return { type, [key]: snapshot[key] };
  };
  return async (method, params = {}, options = {}) => {
    const signal = options.signal;
    switch (method) {
      case "agent.list": return json(["agent", "list"], "agent list", signal);
      case "agent.get": return json(["agent", "get", str(params.target, "target")], "agent get", signal);
      case "pane.list": return json(["pane", "list"], "pane list", signal);
      case "pane.process_info": return json(["pane", "process-info", "--pane", str(params.pane_id, "pane_id")], "pane process-info", signal);
      case "api.snapshot": return json(["api", "snapshot"], "api snapshot", signal);
      case "workspace.list": return snapshotPart("workspaces", "workspace_list", signal);
      case "tab.list": return snapshotPart("tabs", "tab_list", signal);
      case "pane.read": {
        const paneId = str(params.pane_id, "pane_id");
        const source = typeof params.source === "string" && READ_SOURCES.has(params.source) ? params.source : "visible";
        const lines = typeof params.lines === "number" && Number.isSafeInteger(params.lines) && params.lines > 0 ? ["--lines", String(params.lines)] : [];
        // Plain text on stdout (the CLI's default `--format text` is ANSI-stripped); errors are JSON on stderr.
        const result = await forward(["pane", "read", paneId, "--source", source, ...lines], "pane read", signal);
        if (result.code !== 0) envelopeResult(result, "pane read");
        return { type: "pane_read", read: { pane_id: paneId, text: result.stdout } };
      }
      case "agent.prompt": {
        // `agent prompt <target> <text>` takes the text as one literal argument (also `--wait` or `-h`); no `--wait` is sent,
        // so the reply is Herdr's acknowledgement of the write, like the socket request without `wait`.
        const target = str(params.target, "target");
        const text = str(params.text, "text");
        return json(["agent", "prompt", target, text], "agent prompt", signal, REMOTE_PROMPT_TIMEOUT_MS);
      }
      case "pane.send_keys": {
        const paneId = str(params.pane_id, "pane_id");
        const keys = Array.isArray(params.keys) ? params.keys.filter((key): key is string => typeof key === "string" && key.length > 0) : [];
        // A key that looks like an option would be parsed as one; the plugin only sends named keys (`esc`, `ctrl+u`).
        if (keys.length === 0 || keys.some((key) => key.startsWith("-"))) throw new HerdrError("invalid_params", "keys must be named keys");
        return json(["pane", "send-keys", paneId, ...keys], "pane send-keys", signal);
      }
      default:
        // Before anything runs: an unsupported method never reaches the remote machine.
        throw new HerdrError("unsupported_remote", `${method} is not available for agents on other machines`);
    }
  };
}

/** `herdr api snapshot`: the whole server state in one reply (one SSH round trip per machine refresh). */
export const SnapshotSchema = z.object({
  type: z.literal("session_snapshot").optional(),
  snapshot: z.object({
    version: z.string().nullish(),
    workspaces: z.array(z.unknown()).default([]),
    tabs: z.array(z.unknown()).default([]),
    panes: z.array(z.unknown()).default([]),
    agents: z.array(z.unknown()).default([]),
  }).passthrough(),
});

/**
 * Process identity on a remote machine. The local adapters read `/proc` or `ps` for the start time, which the CLI can't
 * forward, so the identity is the pid plus a digest of what Herdr reports for the pane's foreground leader (its argv and
 * kernel name) and the pane's shell pid. A replacement with the same pid, the same command line and the same shell is
 * not detected; that is the documented limit for remote chats.
 */
export function remoteInstanceId(pid: number, process: { foreground_processes?: Array<{ pid: number; name?: string | null; argv?: string[] | null; cmdline?: string | null }>; shell_pid?: number | null } | undefined): string {
  const leader = process?.foreground_processes?.find((candidate) => candidate.pid === pid);
  const facts = JSON.stringify([leader?.name ?? null, leader?.argv ?? leader?.cmdline ?? null, process?.shell_pid ?? null]);
  return `${pid}@remote:${createHash("sha256").update(facts).digest("hex").slice(0, 16)}`;
}

/**
 * Remote machines push no events (the CLI forwards single requests, not `events.subscribe`), so a remote session's
 * subscription only announces itself once and then waits for close: the session's poll timer does all the observing.
 */
export function pollOnlySubscription(signal?: AbortSignal): HerdrSubscription {
  let close!: () => void;
  const closed = new Promise<void>((resolve) => { close = resolve; });
  signal?.addEventListener("abort", () => close(), { once: true });
  if (signal?.aborted) close();
  async function* run(): AsyncGenerator<SubscriptionEventEnvelope> {
    yield { event: "observer.connected", data: undefined };
    await closed;
  }
  const iterator = run();
  return { [Symbol.asyncIterator]: () => iterator, close: () => close() };
}

/** Whether the `herdr-machines` setting lets the plugin contact `machineId`: other machines shown and this one not excluded. */
export function machineAllowed(settings: { showRemote: boolean; excluded: readonly string[] }, machineId: string): boolean {
  return settings.showRemote && !settings.excluded.includes(machineId);
}

/**
 * A machine request that checks the `herdr-machines` setting before every call, so a machine switched off (or every machine,
 * with "Show other machines" off) is not contacted by open chats either. A refused call throws `machine_switched_off` before
 * anything runs; the chat then counts as disconnected and refuses prompts until the machine is switched on again.
 */
export function gatedMachineRequest(request: HerdrRequestFn, allowed: () => Promise<boolean>, label: () => Promise<string>): HerdrRequestFn {
  return async (method, params, options) => {
    if (!(await allowed())) {
      throw new HerdrError("machine_switched_off", `Machine ${await label().catch(() => "")} is switched off in the Herdr plugin settings (Other machines), so Paseo does not contact it; switch it on to use this chat`);
    }
    return request(method, params, options);
  };
}
