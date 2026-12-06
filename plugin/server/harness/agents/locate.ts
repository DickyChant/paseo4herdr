import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { claudeProjectSlug, claudeProjectsDir, claudeTranscriptPath } from "./claude.js";
import { codexSessionsDir, parseCodexMeta, type CodexMeta } from "./codex.js";
import { cursorChatsDir, cursorHome, cursorTranscriptPath } from "./cursor.js";
import { decodeDshFrames, dshHome, dshProjectSlug } from "./dsh.js";
import { argValue, findPeerAgents, openFiles, processEnv, runsProgram, type AgentProcess, type PaneFacts, type PeerAgent, type ProcFs, realProcFs } from "./process.js";
import { record, str } from "./timeline.js";

/**
 * Finding the session file of the agent running in a pane. Each agent leaves different evidence:
 * - Claude Code: Herdr reports the session id (`agent_session`), which names the file exactly.
 * - Cursor CLI: the process holds its chat's `store.db` open, whose directory is the chat id (Linux `/proc`).
 * - Codex: the rollout the process holds open, else `resume <id>`, else the thread id Herdr reports (checked), else the
 *   newest rollout of its folder that no other Codex in that folder could have written (see `attribute`).
 * - DSH: `--resume <id>`, else the newest session of its folder that no other DSH in that folder could have written.
 */
export interface LocatedTranscript {
  path: string;
  /** Session id (or file name) shown to the user and used in row ids. */
  key: string;
  format: "jsonl" | "jsonl-document" | "zstd" | "cursor-store";
  /** For `cursor-store`: the chat's JSONL transcript, read for turn ends and when the store cannot be read. */
  transcript?: string;
  title?: string;
  /** How the file was found: exactly (a native id) or by the newest-file heuristic. */
  match: "exact" | "heuristic";
}

/**
 * What a lookup found: a file; `{ ambiguous }` when files exist but cannot be told apart from another agent's (the
 * message says why; a reader keeps the file it already follows); or null when there is nothing yet.
 */
export type LocateResult = LocatedTranscript | { ambiguous: string } | null;

export interface LocateDeps {
  home: string;
  fs: ProcFs;
  now: () => number;
  /** What earlier lookups saw of other agents (see `PeerHistory`); without it each lookup sees only the present. */
  history?: PeerHistory;
}

/**
 * Other agents seen in a folder, kept across lookups (every reader relocation, every pane) for the daemon's lifetime:
 * evidence of who wrote a file does not vanish when that agent exits or moves on to another session. Keyed by
 * `program\0folder`.
 */
export type PeerHistory = Map<string, FolderHistory>;
interface PeerRecord {
  startMs?: number;
  /** When it was last seen running, and since when it is gone (unset while it runs). */
  lastSeenMs: number;
  endMs?: number;
  /** The session file it held open when last seen. */
  held?: { path: string; createdMs?: number };
}
interface FolderHistory {
  peers: Map<string, PeerRecord>;
  /** Files ever held open or resumed by an agent, by its record key. */
  files: Map<string, string>;
}

const sharedHistory: PeerHistory = new Map();

export const defaultLocateDeps = (): LocateDeps => ({ home: homedir(), fs: realProcFs, now: Date.now, history: sharedHistory });

/** Files written before the process started may still be the one it resumed; allow for clock granularity. */
const START_SLACK_MS = 3000;

async function mtimeMs(path: string): Promise<number | undefined> {
  try { return (await stat(path)).mtimeMs; } catch { return undefined; }
}

async function listDir(path: string): Promise<string[]> {
  try { return await readdir(path); } catch { return []; }
}

/** First line of a file, read up to `limit` bytes. */
async function firstLine(path: string, limit = 512 * 1024): Promise<string | undefined> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return undefined;
  try {
    const buffer = Buffer.alloc(Math.min(limit, 64 * 1024));
    let text = "";
    for (let offset = 0; offset < limit;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      const chunk = buffer.toString("utf8", 0, bytesRead);
      const newline = chunk.indexOf("\n");
      if (newline >= 0) return text + chunk.slice(0, newline);
      text += chunk;
      offset += bytesRead;
    }
    return undefined;
  } finally {
    await file.close();
  }
}

/** The newest of `paths` by mtime that was written at or after `sinceMs` (when known). */
async function newest(paths: readonly string[], sinceMs: number | undefined): Promise<{ path: string; mtime: number } | undefined> {
  let best: { path: string; mtime: number } | undefined;
  for (const path of paths) {
    const mtime = await mtimeMs(path);
    if (mtime === undefined || (sinceMs !== undefined && mtime < sinceMs - START_SLACK_MS)) continue;
    if (!best || mtime > best.mtime) best = { path, mtime };
  }
  return best;
}

function agentProcess(facts: PaneFacts, program: string | RegExp): AgentProcess | undefined {
  return facts.processes.find((candidate) => runsProgram(candidate, program));
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{5,127}$/;

// ---------------------------------------------------------------------------------------------------------------- Claude

export async function locateClaude(facts: PaneFacts, cwd: string, deps: LocateDeps = defaultLocateDeps()): Promise<LocatedTranscript | null> {
  const id = facts.sessionRef?.kind === "id" && SESSION_ID.test(facts.sessionRef.value) ? facts.sessionRef.value : undefined;
  const proc = agentProcess(facts, "claude");
  const dirs = [...new Set([facts.cwd, proc?.cwd, cwd].filter((value): value is string => !!value))];
  if (facts.sessionRef?.kind === "path" && facts.sessionRef.value.endsWith(".jsonl")) {
    return { path: facts.sessionRef.value, key: basename(facts.sessionRef.value, ".jsonl"), format: "jsonl", match: "exact" };
  }
  if (id) {
    for (const dir of dirs) {
      const path = claudeTranscriptPath(dir, id, deps.home);
      if (await mtimeMs(path) !== undefined) return { path, key: id, format: "jsonl", match: "exact" };
    }
    // The agent may have changed directory since it started: look for the id under every project.
    const projects = claudeProjectsDir(deps.home);
    for (const project of await listDir(projects)) {
      const path = join(projects, project, `${id}.jsonl`);
      if (await mtimeMs(path) !== undefined) return { path, key: id, format: "jsonl", match: "exact" };
    }
    // Not written yet (no message so far): the expected path, read once it appears.
    return dirs[0] ? { path: claudeTranscriptPath(dirs[0], id, deps.home), key: id, format: "jsonl", match: "exact" } : null;
  }
  // No session id from Herdr: the newest transcript of the working directory since the process started.
  const dir = dirs[0];
  if (!dir) return null;
  const projectDir = join(claudeProjectsDir(deps.home), claudeProjectSlug(dir));
  const found = await newest((await listDir(projectDir)).filter((name) => name.endsWith(".jsonl")).map((name) => join(projectDir, name)), proc?.startMs);
  return found ? { path: found.path, key: basename(found.path, ".jsonl"), format: "jsonl", match: "heuristic" } : null;
}

// ----------------------------------------------------------------------------------------------------------------- Codex

const pad = (value: number) => String(value).padStart(2, "0");

/** `YYYY/MM/DD` day folders from `sinceMs` (local and UTC dates) to now, newest first; at most `maxDays`. */
function dayFolders(sinceMs: number | undefined, now: number, maxDays = 8): string[] {
  const out = new Set<string>();
  const start = Math.max(sinceMs ?? now - 86_400_000, now - maxDays * 86_400_000) - 86_400_000;
  for (let at = now + 86_400_000; at >= start; at -= 86_400_000) {
    const date = new Date(at);
    out.add(`${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`);
    out.add(`${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}`);
  }
  return [...out];
}

const ROLLOUT_NAME = /^rollout-.*\.jsonl$/;
const ROLLOUT_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const rolloutKey = (path: string) => ROLLOUT_ID.exec(path)?.[1] ?? basename(path, ".jsonl");
const isRollout = (path: string) => ROLLOUT_NAME.test(basename(path)) && /\/(archived_)?sessions\//.test(path);

/** The thread id after `resume` in a Codex command line (`codex [flags] resume <id>`); not `--last` or a flag. */
export function codexResumeId(argv: readonly string[]): string | undefined {
  const at = argv.indexOf("resume");
  const id = at >= 0 ? argv[at + 1] : undefined;
  return id && SESSION_ID.test(id) ? id : undefined;
}

/** Rollout paths by thread id, found by walking every day folder once; misses are retried after a while. */
const rolloutPaths = new Map<string, { path: string | null; at: number }>();
const MISS_RETRY_MS = 30_000;

/** The rollout file of thread `id` anywhere under the Codex home (every date, and archived sessions), or undefined. */
export async function findCodexRollout(home: string, id: string, now = Date.now()): Promise<string | undefined> {
  const cached = rolloutPaths.get(id);
  if (cached?.path && await mtimeMs(cached.path) !== undefined) return cached.path;
  if (cached && !cached.path && now - cached.at < MISS_RETRY_MS) return undefined;
  const suffix = `${id}.jsonl`;
  const sessions = codexSessionsDir(home);
  const roots = [sessions, join(dirname(sessions), "archived_sessions")];
  let found: string | undefined;
  const scan = async (dir: string, depth: number): Promise<void> => {
    for (const name of (await listDir(dir)).sort().reverse()) {
      if (found) return;
      if (depth === 0 ? name.endsWith(suffix) && name.startsWith("rollout-") : /^\d+$/.test(name)) {
        if (depth === 0) found = join(dir, name);
        else await scan(join(dir, name), depth - 1);
      }
    }
  };
  await scan(roots[0]!, 3);
  if (!found) {
    for (const name of await listDir(roots[1]!)) if (name.startsWith("rollout-") && name.endsWith(suffix)) { found = join(roots[1]!, name); break; }
  }
  rolloutPaths.set(id, { path: found ?? null, at: now });
  if (rolloutPaths.size > 1024) rolloutPaths.delete(rolloutPaths.keys().next().value!);
  return found;
}

/**
 * Only top-level threads of an interactive client can be a pane's: not `codex exec`, IDE or SDK threads (by
 * `originator`), and not sub-agent or review threads (`thread_source` other than `user`). `source` is no guide: the TUI
 * reports `vscode` when it runs over the app server.
 */
const interactiveThread = (meta: CodexMeta) => (meta.originator === undefined || !/exec|vscode|mcp|sdk/i.test(meta.originator))
  && (meta.threadSource === undefined || meta.threadSource === "user");

/**
 * Other agents of the same kind in the folder, now and as seen before (gone ones included), and the files known to be
 * theirs. On Linux this is a `/proc` scan for interactive processes (with a terminal) outside the pane's process tree,
 * keyed by pid and start time; elsewhere Herdr's other agents of the same kinds in the folder, start unknown. Each scan
 * updates `deps.history`: new agents are recorded, missing ones are marked gone as of now, held and resumed files are
 * remembered as theirs for good.
 */
async function peersOf(facts: PaneFacts, spec: { program: string | RegExp; kinds: readonly string[]; held: (peer: PeerAgent) => string[]; resumed: (peer: PeerAgent) => Promise<string | undefined>; createdAt: (path: string) => Promise<number | undefined> },
  dir: string, deps: LocateDeps): Promise<{ owned: Set<string>; peers: PeerRecord[] }> {
  const history = deps.history ?? new Map();
  const historyKey = `${String(spec.program)}\0${dir}`;
  const folder = history.get(historyKey) ?? { peers: new Map<string, PeerRecord>(), files: new Map<string, string>() };
  history.set(historyKey, folder);
  const now = deps.now();
  const own = new Set(facts.processes.map((process) => `${process.pid}:${process.startMs ?? "?"}`));
  const seen = new Set<string>();
  const found = await findPeerAgents(spec.program, dir, new Set(facts.processes.map((process) => process.pid)), deps.fs);
  if (found) {
    for (const peer of found) {
      const key = `${peer.process.pid}:${peer.process.startMs ?? "?"}`;
      seen.add(key);
      const record: PeerRecord = folder.peers.get(key) ?? { ...(peer.process.startMs !== undefined ? { startMs: peer.process.startMs } : {}), lastSeenMs: now };
      record.lastSeenMs = now;
      delete record.endMs;
      const held = spec.held(peer);
      for (const file of held) folder.files.set(file, key);
      const resumed = await spec.resumed(peer);
      if (resumed) folder.files.set(resumed, key);
      if (held.length) {
        const current = held[held.length - 1]!;
        if (record.held?.path !== current) {
          const createdMs = await spec.createdAt(current);
          record.held = { path: current, ...(createdMs !== undefined ? { createdMs } : {}) };
        }
      } else delete record.held;
      folder.peers.set(key, record);
    }
  } else {
    for (const other of facts.otherAgents ?? []) {
      if (!spec.kinds.includes(other.kind) || other.cwd !== dir) continue;
      const key = `herdr:${other.terminalId}`;
      seen.add(key);
      const record = folder.peers.get(key) ?? { lastSeenMs: now };
      record.lastSeenMs = now;
      delete record.endMs;
      folder.peers.set(key, record);
    }
  }
  for (const [key, record] of folder.peers) {
    if (seen.has(key) || own.has(key)) continue;
    // The scan of another pane's view excludes that pane's processes; only a process this scan could see counts as gone.
    if (found && key.startsWith("herdr:")) continue;
    if (!found && !key.startsWith("herdr:")) continue;
    record.endMs ??= now;
  }
  // A gone agent matters to any agent that was running while it was (only files created since an agent started can be
  // that agent's), so it is forgotten only once every agent still running in the folder, this pane's included, started
  // after it ended, and that is known: an unknown start time keeps everything.
  const running = [...facts.processes.map((process) => process.startMs), ...[...folder.peers.values()].filter((record) => record.endMs === undefined).map((record) => record.startMs)];
  if (running.every((start) => start !== undefined)) {
    const earliest = Math.min(...(running as number[]));
    for (const [key, record] of folder.peers) if (record.endMs !== undefined && record.endMs < earliest - START_SLACK_MS) folder.peers.delete(key);
  }
  const owned = new Set<string>();
  for (const [file, owner] of folder.files) if (!own.has(owner)) owned.add(file);
  const peers = [...folder.peers].filter(([key]) => !own.has(key)).map(([, record]) => record);
  return { owned, peers };
}

/**
 * Whether `peer` could have created a session file at `createdMs`: it was running then, and it was not known to be on an
 * older session afterwards (holding a file created before then, when last seen after then).
 */
function couldHaveWritten(peer: PeerRecord, createdMs: number): boolean {
  if (peer.startMs !== undefined && createdMs < peer.startMs - START_SLACK_MS) return false;
  if (peer.endMs !== undefined && createdMs > peer.endMs) return false;
  const held = peer.held;
  if (held?.createdMs !== undefined && held.createdMs <= createdMs && createdMs <= peer.lastSeenMs) return false;
  return true;
}

interface Candidate { path: string; mtime: number; createdMs?: number }

/**
 * The newest candidate, written since this process started, that can only be this pane's: no other agent holds or
 * resumed it, ever, and no other agent, running or gone, could have created it (see `couldHaveWritten`). With no other
 * agent ever seen in the folder, that is the newest file written since the process started.
 */
function attribute(candidates: readonly Candidate[], ownStart: number | undefined, owned: ReadonlySet<string>, peers: readonly PeerRecord[]): Candidate | undefined {
  const usable = freeSince(candidates, owned, ownStart).filter((candidate) => !peers.length || (candidate.createdMs !== undefined
    && (ownStart === undefined || candidate.createdMs >= ownStart - START_SLACK_MS)
    && !peers.some((peer) => couldHaveWritten(peer, candidate.createdMs!))));
  let best: Candidate | undefined;
  for (const candidate of usable) {
    if (!best || candidate.mtime > best.mtime || (candidate.mtime === best.mtime && (candidate.createdMs ?? 0) > (best.createdMs ?? 0))) best = candidate;
  }
  return best;
}

/** Files no other agent holds or resumed, written since the process started. */
const freeSince = (candidates: readonly Candidate[], owned: ReadonlySet<string>, ownStart: number | undefined) =>
  candidates.filter((candidate) => !owned.has(candidate.path) && (ownStart === undefined || candidate.mtime >= ownStart - START_SLACK_MS));

const ambiguity = (label: string, flag: string) =>
  `Another ${label} agent works in this folder, so Paseo cannot tell which session file is this pane's; nothing is shown until it can. Run each ${label} agent in its own folder, or start it with ${flag}.`;

export async function locateCodex(facts: PaneFacts, cwd: string, deps: LocateDeps = defaultLocateDeps()): Promise<LocateResult> {
  const proc = agentProcess(facts, "codex");
  const exact = (path: string): LocatedTranscript => ({ path, key: rolloutKey(path), format: "jsonl", match: "exact" });
  const dir = proc?.cwd ?? facts.cwd ?? cwd;
  const dirs = new Set([proc?.cwd, facts.cwd, cwd].filter((value): value is string => !!value));
  const metaOf = async (path: string) => { const line = await firstLine(path); return line ? parseCodexMeta(line) : undefined; };
  const createdOf = async (path: string) => { const stamp = (await metaOf(path))?.timestamp; const at = stamp ? Date.parse(stamp) : Number.NaN; return Number.isFinite(at) ? at : undefined; };
  // The other agents are recorded on every lookup, exact ones too: a later lookup without exact evidence needs them.
  const { owned, peers } = await peersOf(facts, {
    program: "codex", kinds: ["codex"], createdAt: createdOf,
    held: (peer) => peer.openFiles.filter(isRollout),
    resumed: async (peer) => { const id = codexResumeId(peer.process.argv); return id ? findCodexRollout(deps.home, id, deps.now()) : undefined; },
  }, dir, deps);
  // 1. The rollout the pane's Codex holds open (an interactive `codex` without the app-server daemon keeps it open).
  for (const process of facts.processes.slice(0, 16)) {
    const held = (await openFiles(process.pid, deps.fs)).find(isRollout);
    if (held) return exact(held);
  }
  // 2. `codex resume <id>` names the thread, whatever its date.
  const resumeId = codexResumeId(proc?.argv ?? []);
  if (resumeId) {
    const named = await findCodexRollout(deps.home, resumeId, deps.now());
    return named ? exact(named) : { ambiguous: `Codex was started with \`resume ${resumeId}\`, but no session file with that id was found under ${codexSessionsDir(deps.home)}.` };
  }
  // 3. The thread id Herdr reports, when it is an interactive thread of this folder that no other agent holds.
  const refId = facts.sessionRef?.kind === "id" && SESSION_ID.test(facts.sessionRef.value) ? facts.sessionRef.value : undefined;
  if (refId) {
    const path = await findCodexRollout(deps.home, refId, deps.now());
    const meta = path && !owned.has(path) ? await metaOf(path) : undefined;
    if (path && meta && dirs.has(meta.cwd) && interactiveThread(meta)) return exact(path);
  }
  // 4. The newest interactive rollout of this folder written since the process started, if only this pane could have written it.
  const candidates: Candidate[] = [];
  for (const folder of dayFolders(proc?.startMs, deps.now()).map((day) => join(codexSessionsDir(deps.home), day))) {
    for (const name of await listDir(folder)) {
      if (!ROLLOUT_NAME.test(name)) continue;
      const path = join(folder, name);
      const mtime = await mtimeMs(path);
      if (mtime === undefined) continue;
      const meta = await metaOf(path);
      if (!meta || !dirs.has(meta.cwd) || !interactiveThread(meta)) continue;
      const created = meta.timestamp ? Date.parse(meta.timestamp) : Number.NaN;
      candidates.push({ path, mtime, ...(Number.isFinite(created) ? { createdMs: created } : {}) });
    }
  }
  const found = attribute(candidates, proc?.startMs, owned, peers);
  if (found) return { path: found.path, key: rolloutKey(found.path), format: "jsonl", match: "heuristic" };
  return freeSince(candidates, owned, proc?.startMs).length && peers.length ? { ambiguous: ambiguity("Codex", "`codex resume <id>`") } : null;
}

// ---------------------------------------------------------------------------------------------------------------- Cursor

async function cursorMeta(chatDir: string): Promise<{ cwd?: string; title?: string; updatedAtMs?: number }> {
  try {
    const value = record(JSON.parse(await readFile(join(chatDir, "meta.json"), "utf8")));
    return {
      ...(str(value?.cwd) ? { cwd: str(value?.cwd) } : {}),
      ...(str(value?.title)?.trim() ? { title: str(value?.title)!.trim().slice(0, 512) } : {}),
      ...(typeof value?.updatedAtMs === "number" ? { updatedAtMs: value.updatedAtMs } : {}),
    };
  } catch {
    return {};
  }
}

const CURSOR_PROGRAM = /(^|\/)(cursor-agent|agent)$|cursor-agent\/versions\/[^/]+\/index\.js$/;

export async function locateCursor(facts: PaneFacts, cwd: string, deps: LocateDeps = defaultLocateDeps()): Promise<LocatedTranscript | null> {
  const proc = agentProcess(facts, CURSOR_PROGRAM) ?? facts.processes[0];
  const dir = proc?.cwd ?? facts.cwd ?? cwd;
  const chatsRoot = join(cursorHome(deps.home), "chats");
  // The running chat: the `store.db` the process holds open.
  for (const process of facts.processes.slice(0, 8)) {
    for (const path of await openFiles(process.pid, deps.fs)) {
      if (!path.startsWith(`${chatsRoot}/`) || basename(path) !== "store.db") continue;
      const chatDir = dirname(path);
      const chatId = basename(chatDir);
      const meta = await cursorMeta(chatDir);
      return { path, transcript: cursorTranscriptPath(meta.cwd ?? dir, chatId, deps.home), key: chatId, format: "cursor-store", match: "exact", ...(meta.title ? { title: meta.title } : {}) };
    }
  }
  const resumeId = argValue(proc?.argv ?? [], "--resume");
  if (resumeId && SESSION_ID.test(resumeId)) {
    const chatDir = join(cursorChatsDir(dir, deps.home), resumeId);
    const meta = await cursorMeta(chatDir);
    return { path: join(chatDir, "store.db"), transcript: cursorTranscriptPath(meta.cwd ?? dir, resumeId, deps.home), key: resumeId, format: "cursor-store", match: "exact", ...(meta.title ? { title: meta.title } : {}) };
  }
  // Without /proc: the chat of this folder updated most recently since the process started.
  const chats = cursorChatsDir(dir, deps.home);
  let best: { id: string; at: number; title?: string; cwd?: string } | undefined;
  for (const id of await listDir(chats)) {
    const meta = await cursorMeta(join(chats, id));
    const at = meta.updatedAtMs ?? 0;
    if (proc?.startMs !== undefined && at < proc.startMs - START_SLACK_MS) continue;
    if (!best || at > best.at) best = { id, at, ...(meta.title ? { title: meta.title } : {}), ...(meta.cwd ? { cwd: meta.cwd } : {}) };
  }
  return best ? { path: join(chats, best.id, "store.db"), transcript: cursorTranscriptPath(best.cwd ?? dir, best.id, deps.home), key: best.id, format: "cursor-store", match: "heuristic", ...(best.title ? { title: best.title } : {}) } : null;
}

// ------------------------------------------------------------------------------------------------------------------- DSH

/** `createdAt` (ms) from a DSH session file's header record, decoding only its first frames. */
async function dshCreatedAt(path: string): Promise<number | undefined> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return undefined;
  try {
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const text = decodeDshFrames(buffer.subarray(0, bytesRead)).text;
    const header = record(JSON.parse(text.slice(0, text.indexOf("\n"))));
    return header?.type === "session" && typeof header.createdAt === "number" ? header.createdAt : undefined;
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

export async function locateDsh(facts: PaneFacts, cwd: string, deps: LocateDeps = defaultLocateDeps()): Promise<LocateResult> {
  const proc = agentProcess(facts, "dsh") ?? facts.processes.find((candidate) => /dsh/i.test(candidate.argv.join(" ")));
  const home = (proc ? await processEnv(proc.pid, "DSH_HOME", deps.fs) : undefined) ?? dshHome(deps.home);
  const dir = proc?.cwd ?? facts.cwd ?? cwd;
  const projectDir = join(home, "sessions", dshProjectSlug(dir));
  const sessionFile = (name: string) => join(projectDir, name, "session.v4.jsonl.zstd");
  const keyOf = (path: string) => basename(dirname(path)).replace(/^session-/, "");
  const names = await listDir(projectDir);
  const named = (id: string | undefined) => {
    const name = id && SESSION_ID.test(id) ? names.find((entry) => entry === id || entry === `session-${id}`) : undefined;
    return name ? sessionFile(name) : undefined;
  };
  // The other agents are recorded on every lookup, exact ones too: a later lookup without exact evidence needs them.
  const { owned, peers } = await peersOf(facts, {
    program: "dsh", kinds: ["dsh-tui", "dsh"], createdAt: dshCreatedAt,
    held: () => [], // DSH keeps no session file open
    resumed: async (peer) => named(argValue(peer.process.argv, "--resume", "--session")),
  }, dir, deps);
  const resumeId = argValue(proc?.argv ?? [], "--resume", "--session");
  if (resumeId && SESSION_ID.test(resumeId)) {
    const path = named(resumeId);
    return path ? { path, key: resumeId, format: "zstd", match: "exact" } : { ambiguous: `DSH was started with \`--resume ${resumeId}\`, but no session with that id was found in ${projectDir}.` };
  }
  const candidates: Candidate[] = [];
  for (const name of names) {
    const path = sessionFile(name);
    const mtime = await mtimeMs(path);
    if (mtime === undefined) continue;
    const created = await dshCreatedAt(path);
    candidates.push({ path, mtime, ...(created !== undefined ? { createdMs: created } : {}) });
  }
  const found = attribute(candidates, proc?.startMs, owned, peers);
  if (found) return { path: found.path, key: keyOf(found.path), format: "zstd", match: "heuristic" };
  return freeSince(candidates, owned, proc?.startMs).length && peers.length ? { ambiguous: ambiguity("DSH", "`--resume <id>`") } : null;
}
