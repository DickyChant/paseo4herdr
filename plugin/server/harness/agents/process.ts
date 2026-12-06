import { readdir, readFile, readlink } from "node:fs/promises";
import { PaneProcessInfoResultSchema } from "../../herdr/schema.js";
import type { PaneObservation } from "../types.js";
import { record, str } from "./timeline.js";

/**
 * Live facts about the agent behind a pane, for finding its session file: Herdr's agent entry (kind, cwd, native
 * session ref) and the agent process (pid, argv, cwd, start time). `/proc` is read on Linux only; elsewhere the
 * process facts are what Herdr reports and the start time is unknown.
 */
export interface AgentProcess {
  pid: number;
  argv: string[];
  name: string;
  cwd?: string;
  /** Wall-clock start in ms; undefined when it cannot be read. */
  startMs?: number;
}

export interface PaneFacts {
  /** Herdr's working directory for the pane (agent cwd, else foreground cwd). */
  cwd?: string;
  /** Herdr's native session ref value, when Herdr reports one (Claude: the session id). */
  sessionRef?: { kind: string; value: string };
  /** Foreground leader and its descendants, leader first. */
  processes: AgentProcess[];
  /** Herdr's other agents (other terminals): kind and working directory. */
  otherAgents?: { terminalId: string; kind: string; cwd?: string }[];
}

export interface ProcFs {
  readFile(path: string): Promise<string>;
  readlink(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
  platform: NodeJS.Platform;
}

export const realProcFs: ProcFs = {
  readFile: (path) => readFile(path, "utf8"),
  readlink: (path) => readlink(path),
  readdir: (path) => readdir(path),
  platform: process.platform,
};

/** Clock ticks per second for `/proc/<pid>/stat` start times; 100 on every mainstream Linux build. */
const CLK_TCK = 100;
let bootTimeMs: number | undefined;

async function linuxBootTime(fs: ProcFs): Promise<number | undefined> {
  if (bootTimeMs !== undefined) return bootTimeMs;
  const btime = /^btime (\d+)$/m.exec(await fs.readFile("/proc/stat").catch(() => ""))?.[1];
  if (btime) bootTimeMs = Number(btime) * 1000;
  return bootTimeMs;
}

interface StatFields { ppid: number; startTicks: number; tty: number }

function parseStat(stat: string): StatFields | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  const tty = Number(fields[4]);
  const startTicks = Number(fields[19]);
  return Number.isSafeInteger(ppid) && Number.isSafeInteger(startTicks) ? { ppid, startTicks, tty: Number.isSafeInteger(tty) ? tty : 0 } : undefined;
}

async function linuxProcess(pid: number, fs: ProcFs, known?: { name?: string; argv?: string[]; cwd?: string }): Promise<AgentProcess | undefined> {
  const stat = parseStat(await fs.readFile(`/proc/${pid}/stat`).catch(() => ""));
  if (!stat) return known ? { pid, name: known.name ?? "", argv: known.argv ?? [], ...(known.cwd ? { cwd: known.cwd } : {}) } : undefined;
  const boot = await linuxBootTime(fs);
  const argv = known?.argv?.length ? known.argv : (await fs.readFile(`/proc/${pid}/cmdline`).catch(() => "")).split("\0").filter(Boolean);
  const name = known?.name || (await fs.readFile(`/proc/${pid}/comm`).catch(() => "")).trim();
  const cwd = await fs.readlink(`/proc/${pid}/cwd`).catch(() => known?.cwd);
  return { pid, argv, name, ...(cwd ? { cwd } : {}), ...(boot !== undefined ? { startMs: boot + (stat.startTicks * 1000) / CLK_TCK } : {}) };
}

/** Descendants of `root` (breadth first, at most `limit`), from one scan of `/proc/<pid>/stat`. */
async function linuxDescendants(root: number, fs: ProcFs, limit = 64): Promise<number[]> {
  const children = new Map<number, number[]>();
  const entries = await fs.readdir("/proc").catch(() => [] as string[]);
  await Promise.all(entries.filter((entry) => /^\d+$/.test(entry)).map(async (entry) => {
    const stat = parseStat(await fs.readFile(`/proc/${entry}/stat`).catch(() => ""));
    if (!stat) return;
    const list = children.get(stat.ppid) ?? [];
    list.push(Number(entry));
    children.set(stat.ppid, list);
  }));
  const out: number[] = [];
  const queue = [...(children.get(root) ?? [])];
  while (queue.length && out.length < limit) {
    const pid = queue.shift()!;
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

/** Herdr's `agent.list` entry for the pane's terminal, if any. */
export async function agentEntry(pane: PaneObservation, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
  return (await agentEntries(pane, signal)).find((agent) => agent.terminal_id === pane.terminalId);
}

async function agentEntries(pane: PaneObservation, signal: AbortSignal): Promise<Record<string, unknown>[]> {
  const response = record(await pane.request("agent.list", {}, { signal }));
  return (Array.isArray(response?.agents) ? response.agents : []).map(record).filter((agent): agent is Record<string, unknown> => !!agent);
}

/**
 * The facts for `pane`, read now. `withDescendants` also scans `/proc` for the leader's descendants (DSH runs under a
 * supervisor). Herdr failures throw; process details that cannot be read are left out.
 */
export async function readPaneFacts(pane: PaneObservation, options: { withDescendants?: boolean; signal?: AbortSignal; fs?: ProcFs } = {}): Promise<PaneFacts> {
  const fs = options.fs ?? realProcFs;
  const signal = options.signal ? AbortSignal.any([pane.signal, options.signal, AbortSignal.timeout(3000)]) : AbortSignal.any([pane.signal, AbortSignal.timeout(3000)]);
  const entries = await agentEntries(pane, signal);
  const agent = entries.find((entry) => entry.terminal_id === pane.terminalId);
  const ref = record(agent?.agent_session);
  const cwd = str(agent?.cwd) || str(agent?.foreground_cwd) || undefined;
  const otherAgents = entries.filter((entry) => entry !== agent && typeof entry.terminal_id === "string" && typeof entry.agent === "string")
    .map((entry) => {
      const where = str(entry.cwd) || str(entry.foreground_cwd);
      return { terminalId: entry.terminal_id as string, kind: entry.agent as string, ...(where ? { cwd: where } : {}) };
    });
  const facts: PaneFacts = {
    ...(cwd ? { cwd } : {}),
    ...(ref && typeof ref.value === "string" && typeof ref.kind === "string" ? { sessionRef: { kind: ref.kind, value: ref.value } } : {}),
    processes: [],
    otherAgents,
  };
  const paneId = pane.paneId() ?? str(agent?.pane_id);
  if (!paneId) return facts;
  const info = PaneProcessInfoResultSchema.parse(await pane.request("pane.process_info", { pane_id: paneId }, { signal })).process_info;
  const leaderPid = info.foreground_process_group_id;
  if (!leaderPid) return facts;
  const reported = info.foreground_processes.find((process) => process.pid === leaderPid);
  const known = { name: reported?.name, argv: reported?.argv ?? undefined, cwd: reported?.cwd ?? undefined };
  if (fs.platform !== "linux") {
    facts.processes.push({ pid: leaderPid, name: known.name ?? "", argv: known.argv ?? [], ...(known.cwd ? { cwd: known.cwd } : {}) });
    return facts;
  }
  const leader = await linuxProcess(leaderPid, fs, known);
  if (leader) facts.processes.push(leader);
  if (options.withDescendants) {
    for (const pid of await linuxDescendants(leaderPid, fs)) {
      const child = await linuxProcess(pid, fs);
      if (child) facts.processes.push(child);
    }
  }
  return facts;
}

/** Paths of the files process `pid` holds open (Linux only; empty when unreadable). */
export async function openFiles(pid: number, fs: ProcFs = realProcFs): Promise<string[]> {
  if (fs.platform !== "linux") return [];
  const fds = await fs.readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
  const links = await Promise.all(fds.slice(0, 4096).map((fd) => fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")));
  return links.filter((link) => link.startsWith("/"));
}

/** One variable from the process environment (Linux only; undefined when unreadable). */
export async function processEnv(pid: number, name: string, fs: ProcFs = realProcFs): Promise<string | undefined> {
  if (fs.platform !== "linux") return undefined;
  const environ = await fs.readFile(`/proc/${pid}/environ`).catch(() => "");
  const prefix = `${name}=`;
  return environ.split("\0").find((entry) => entry.startsWith(prefix))?.slice(prefix.length) || undefined;
}

/** The value after `flag` in argv (`--resume x` or `--resume=x`). */
export function argValue(argv: readonly string[], ...flags: string[]): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    for (const flag of flags) {
      if (arg === flag && index + 1 < argv.length) return argv[index + 1];
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

const baseName = (value: string): string => value.slice(value.lastIndexOf("/") + 1);

/** Whether `process` runs the program `program`: by kernel name, argv0, or a Node script whose file is named so. */
export function runsProgram(process: AgentProcess, program: string | RegExp): boolean {
  const test = (value: string | undefined) => !!value && (typeof program === "string" ? baseName(value) === program : program.test(value));
  if (test(process.name) || test(process.argv[0])) return true;
  const interpreter = baseName(process.argv[0] ?? "");
  if (!/^(node|nodejs|bun|deno)$/.test(interpreter) && !/^(node|nodejs|bun|deno)$/.test(process.name)) return false;
  return test(process.argv.slice(1).find((arg) => !arg.startsWith("-")));
}

/** Another interactive agent of the same program working in the same folder, and what it holds open. */
export interface PeerAgent {
  /** The outermost matching process of its group (a wrapper and its native child count once). */
  process: AgentProcess;
  /** Files any process of the group holds open. */
  openFiles: string[];
}

/**
 * Other interactive agents running `program` in `cwd`: processes with a controlling terminal (so not a background
 * daemon), outside `exclude` (the pane's own process tree), grouped so a wrapper and its child count once. Linux only;
 * elsewhere the result is undefined (unknown), not empty.
 */
export async function findPeerAgents(program: string | RegExp, cwd: string, exclude: ReadonlySet<number>, fs: ProcFs = realProcFs): Promise<PeerAgent[] | undefined> {
  if (fs.platform !== "linux") return undefined;
  const entries = await fs.readdir("/proc").catch(() => undefined);
  if (!entries) return undefined;
  const matched = new Map<number, { stat: StatFields; process: AgentProcess }>();
  await Promise.all(entries.filter((entry) => /^\d+$/.test(entry)).map(async (entry) => {
    const pid = Number(entry);
    if (exclude.has(pid)) return;
    const stat = parseStat(await fs.readFile(`/proc/${pid}/stat`).catch(() => ""));
    if (!stat || !stat.tty || exclude.has(stat.ppid)) return;
    if (await fs.readlink(`/proc/${pid}/cwd`).catch(() => undefined) !== cwd) return;
    const process = await linuxProcess(pid, fs);
    if (process && runsProgram(process, program)) matched.set(pid, { stat, process });
  }));
  const groups = new Map<number, PeerAgent>();
  const rootOf = (pid: number): number => {
    let at = pid;
    for (let hops = 0; hops < 8; hops++) {
      const parent = matched.get(at)!.stat.ppid;
      if (!matched.has(parent)) return at;
      at = parent;
    }
    return at;
  };
  for (const [pid] of matched) {
    const root = rootOf(pid);
    const group = groups.get(root) ?? { process: matched.get(root)!.process, openFiles: [] };
    group.openFiles.push(...await openFiles(pid, fs));
    groups.set(root, group);
  }
  return [...groups.values()];
}
