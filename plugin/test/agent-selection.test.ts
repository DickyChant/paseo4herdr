import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CursorChatSource, cursorRootMessageIds } from "../server/harness/agents/cursor-store.js";
import { mapCodexRecord } from "../server/harness/agents/codex.js";
import { mapCursorRecord } from "../server/harness/agents/cursor.js";
import { mapDshRecord } from "../server/harness/agents/dsh.js";
import { findCodexRollout, locateCodex, locateDsh, type LocateDeps, type LocateResult, type PeerHistory } from "../server/harness/agents/locate.js";
import type { AgentProcess, PaneFacts, ProcFs } from "../server/harness/agents/process.js";
import { AgentTranscriptReader } from "../server/harness/agents/reader.js";
import { mapClaudeRecord } from "../server/harness/agents/claude.js";
import { TimelineBuilder } from "../server/harness/agents/timeline.js";
import type { PaneObservation } from "../server/harness/types.js";
import { agentFixture, summarize } from "./agent-fixture-helpers.js";

const DSH_PROMPT = (text: string, at: number) => ({ type: "user/message", seq: 1, time: at, data: { source: { kind: "user" }, content: [{ type: "text", text }] } });
const zstdCompressSync = (zlib as unknown as { zstdCompressSync: (input: Buffer) => Buffer }).zstdCompressSync;

let home: string;
let history: PeerHistory;
const saved: Record<string, string | undefined> = {};
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-selection-"));
  history = new Map();
  for (const name of ["CODEX_HOME", "DSH_HOME"]) { saved[name] = process.env[name]; delete process.env[name]; }
});
afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  await rm(home, { recursive: true, force: true });
});

async function touch(path: string, content: string | Buffer, mtimeMs: number): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
  await utimes(path, mtimeMs / 1000, mtimeMs / 1000);
}

/** A fake Linux `/proc` (boot time 0, 100 ticks per second) with the given processes. */
interface FakeProcess { pid: number; ppid?: number; tty?: number; cwd: string; argv: string[]; comm?: string; startMs: number; fds?: string[] }
function fakeProc(processes: FakeProcess[]): ProcFs {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const get = (path: string) => byPid.get(Number(/^\/proc\/(\d+)\//.exec(path)?.[1]));
  return {
    platform: "linux",
    readdir: async (path) => {
      if (path === "/proc") return [...byPid.keys()].map(String);
      const entry = get(path);
      if (entry && path.endsWith("/fd")) return (entry.fds ?? []).map((_, index) => String(index + 3));
      throw new Error("ENOENT");
    },
    readFile: async (path) => {
      if (path === "/proc/stat") return "cpu 0\nbtime 0\n";
      const entry = get(path);
      if (!entry) throw new Error("ENOENT");
      if (path.endsWith("/stat")) {
        const fields = ["S", String(entry.ppid ?? 1), "0", "0", String(entry.tty ?? 34816), ...Array(14).fill("0"), String(Math.round(entry.startMs / 10)), "0"];
        return `${entry.pid} (${entry.comm ?? entry.argv[0]}) ${fields.join(" ")}`;
      }
      if (path.endsWith("/cmdline")) return `${entry.argv.join("\0")}\0`;
      if (path.endsWith("/comm")) return `${entry.comm ?? entry.argv[0]}\n`;
      throw new Error("EACCES");
    },
    readlink: async (path) => {
      const entry = get(path);
      if (!entry) throw new Error("ENOENT");
      if (path.endsWith("/cwd")) return entry.cwd;
      const fd = /\/fd\/(\d+)$/.exec(path)?.[1];
      if (fd) return entry.fds?.[Number(fd) - 3] ?? "/dev/null";
      throw new Error("EINVAL");
    },
  };
}

const asProcess = (entry: FakeProcess): AgentProcess => ({ pid: entry.pid, name: entry.comm ?? entry.argv[0]!, argv: entry.argv, cwd: entry.cwd, startMs: entry.startMs });
const deps = (fs: ProcFs, now: number): LocateDeps => ({ home, fs, now: () => now, history });
/** The user prompts a reader shows. */
const prompts = async (reader: AgentTranscriptReader) => (await reader.snapshot()).items.filter((item) => item.type === "user_message").map((item) => (item as { text: string }).text);
const day = (at: number) => { const d = new Date(at); return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`; };
const keyOf = (result: LocateResult) => (result && "key" in result ? result.key : result);

describe("Codex: a pane never takes another Codex's rollout", () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);
  const S = now - 600_000;
  const cwd = "/work/demo";
  const rollout = async (id: string, createdMs: number, options: { cwd?: string; source?: string; originator?: string; threadSource?: string; folder?: string; mtimeMs?: number; prompt?: string } = {}) => {
    const path = join(home, ".codex/sessions", options.folder ?? day(createdMs), `rollout-2026-12-06T00-00-00-${id}.jsonl`);
    const payload = { id, cwd: options.cwd ?? cwd, timestamp: new Date(createdMs).toISOString(), originator: options.originator ?? "codex-tui", source: options.source ?? "vscode", thread_source: options.threadSource ?? "user" };
    const prompt = options.prompt ? `${JSON.stringify({ type: "event_msg", timestamp: new Date(createdMs + 1000).toISOString(), payload: { type: "user_message", message: options.prompt } })}\n` : "";
    await touch(path, `${JSON.stringify({ type: "session_meta", payload })}\n${prompt}`, options.mtimeMs ?? now - 1000);
    return path;
  };
  const A = "00000000-0000-4000-8000-00000000000a";
  const B = "00000000-0000-4000-8000-00000000000b";
  const C = "00000000-0000-4000-8000-00000000000c";
  const paneA: FakeProcess = { pid: 100, ppid: 10, cwd, argv: ["codex"], startMs: S };

  it("keeps pane A on its own rollout after pane B, started later in the same folder, writes a newer one", async () => {
    await rollout(A, S + 10_000);
    const paneB: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S + 60_000 };
    // Before B exists: A's file.
    expect(keyOf(await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA]), now)))).toBe(A);
    await rollout(B, S + 70_000);
    // B wrote later (its rollout is the newest), but B could have written it and A's file predates B: A keeps A.
    const fs = fakeProc([paneA, paneB]);
    expect(await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fs, now))).toMatchObject({ key: A, match: "heuristic" });
    // B, seen from its own pane, is ambiguous: A was running when B's rollout was created and could have written it
    // (a /new). Having written an older file does not account for A.
    expect(await locateCodex({ cwd, processes: [asProcess(paneB)] }, cwd, deps(fs, now))).toMatchObject({ ambiguous: expect.stringContaining("Another Codex agent") });
  });

  it("never switches to a new session an older peer starts after this pane's (the peer's /new)", async () => {
    // Peer B starts and creates B1; pane A starts later and creates A1.
    const paneB: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S - 60_000 };
    await rollout(B, S - 50_000);
    await rollout(A, S + 10_000);
    const fs = fakeProc([paneA, paneB]);
    // B was running when A1 was created, so even A1 is not A's for certain.
    expect(await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fs, now))).toMatchObject({ ambiguous: expect.any(String) });
    // B then starts a new session C: still never offered to A.
    await rollout(C, S + 120_000, { mtimeMs: now });
    expect(await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fs, now))).toMatchObject({ ambiguous: expect.any(String) });
    // The other order (a separate situation, so no memory of the peer above): A first (A1), B later (B1), then B's
    // /new (C). A keeps A1.
    history.clear();
    const laterB: FakeProcess = { ...paneB, startMs: S + 60_000 };
    await rollout(B, S + 70_000);
    expect(keyOf(await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, laterB]), now)))).toBe(A);
  });

  it("keeps the reader on this pane's rollout when the peer creates a new session (relocation every 4 s)", async () => {
    const paneB: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S + 60_000 };
    await rollout(A, S + 10_000, { prompt: "own prompt" });
    await rollout(B, S + 70_000, { prompt: "peer first prompt" });
    const fs = fakeProc([paneA, paneB]);
    let clock = 0;
    const reader = new AgentTranscriptReader({ id: "codex", label: "Codex", mapper: mapCodexRecord,
      locate: async () => locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fs, now)) }, readerPane("codex", cwd), cwd, () => clock);
    const texts = async () => (await reader.snapshot()).items.filter((item) => item.type === "user_message").map((item) => (item as { text: string }).text);
    expect(await texts()).toEqual(["own prompt"]);
    await rollout(C, S + 300_000, { prompt: "peer new session", mtimeMs: now + 5000 });
    clock += 5000;
    expect(await texts()).toEqual(["own prompt"]);
    clock += 5000;
    expect(await texts()).toEqual(["own prompt"]);
    expect(reader.located?.key).toBe(A);
    reader.close();
  });

  it("stays on this pane's rollout after the peer that created a newer session exits", async () => {
    let procs: FakeProcess[] = [paneA, { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S + 60_000 }];
    await rollout(A, S + 10_000, { prompt: "own prompt" });
    let clock = now;
    const reader = new AgentTranscriptReader({ id: "codex", label: "Codex", mapper: mapCodexRecord,
      locate: async () => locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc(procs), clock)) }, readerPane("codex", cwd), cwd, () => clock);
    expect(await prompts(reader)).toEqual(["own prompt"]);
    await rollout(B, S + 300_000, { prompt: "peer new session", mtimeMs: clock + 1000 });
    clock += 5000;
    expect(await prompts(reader)).toEqual(["own prompt"]);
    procs = [paneA]; // B exits
    for (let step = 0; step < 3; step++) { clock += 5000; expect(await prompts(reader)).toEqual(["own prompt"]); }
    // Long after (A still running): B is not forgotten while an agent that ran alongside it remains.
    clock += 8 * 24 * 3600_000;
    expect(await prompts(reader)).toEqual(["own prompt"]);
    expect(reader.located?.key).toBe(A);
    reader.close();
    // A new reader in the same daemon (the chat reopened) remembers B too.
    const again = new AgentTranscriptReader({ id: "codex", label: "Codex", mapper: mapCodexRecord,
      locate: async () => locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc(procs), clock)) }, readerPane("codex", cwd), cwd, () => clock);
    expect(await prompts(again)).toEqual(["own prompt"]);
    again.close();
  });

  it("records the other agents during exact lookups too, so a later fallback still excludes a gone peer's file", async () => {
    const a1 = await rollout(A, S + 10_000, { prompt: "own prompt" });
    let procs: FakeProcess[] = [{ ...paneA, fds: [a1] }, { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S + 60_000 }];
    let clock = now;
    const reader = new AgentTranscriptReader({ id: "codex", label: "Codex", mapper: mapCodexRecord,
      locate: async () => locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc(procs), clock)) }, readerPane("codex", cwd), cwd, () => clock);
    expect(await prompts(reader)).toEqual(["own prompt"]);
    expect(reader.located?.match).toBe("exact");
    await rollout(B, S + 300_000, { prompt: "peer new session", mtimeMs: clock + 1000 });
    clock += 5000;
    expect(await prompts(reader)).toEqual(["own prompt"]);
    procs = [paneA]; // B exits, and A no longer holds its file open
    for (let step = 0; step < 3; step++) { clock += 5000; expect(await prompts(reader)).toEqual(["own prompt"]); }
    reader.close();
    // A fresh lookup does not offer B's file either: it finds A's own (created before B started).
    expect(keyOf(await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc(procs), clock)))).toBe(A);
  });

  it("forgets a gone peer only once every running agent in the folder started after it ended", async () => {
    await rollout(B, S + 70_000, { prompt: "peer" });
    const peer: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S + 60_000 };
    await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, peer]), now));
    await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA]), now + 1000)); // B gone
    expect([...history.values()][0]!.peers.size).toBe(1);
    // A exits too; a new Codex starts in the pane later and writes its own session: B's record is dropped, and B's
    // older file is not this agent's anyway.
    const fresh: FakeProcess = { pid: 300, ppid: 10, cwd, argv: ["codex"], startMs: now + 60_000 };
    await rollout(C, now + 70_000, { mtimeMs: now + 80_000 });
    expect(keyOf(await locateCodex({ cwd, processes: [asProcess(fresh)] }, cwd, deps(fakeProc([fresh]), now + 90_000)))).toBe(C);
  });

  it("never takes a peer's earlier session after the peer moves on to another one (open-file rotation)", async () => {
    const b1 = await rollout(B, S - 50_000, { prompt: "peer first" });
    const peer: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S - 60_000, fds: [b1] };
    await rollout(A, S + 10_000, { prompt: "own prompt" });
    let clock = now;
    let procs = [paneA, peer];
    const reader = new AgentTranscriptReader({ id: "codex", label: "Codex", mapper: mapCodexRecord,
      locate: async () => locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc(procs), clock)) }, readerPane("codex", cwd), cwd, () => clock);
    expect(await prompts(reader)).toEqual(["own prompt"]);
    const b2 = await rollout(C, S + 300_000, { prompt: "peer second", mtimeMs: clock + 1000 });
    procs = [paneA, { ...peer, fds: [b2] }];
    clock += 5000;
    expect(await prompts(reader)).toEqual(["own prompt"]);
    const b3 = await rollout("00000000-0000-4000-8000-00000000000d", S + 400_000, { prompt: "peer third", mtimeMs: clock + 1000 });
    procs = [paneA, { ...peer, fds: [b3] }];
    clock += 5000;
    expect(await prompts(reader)).toEqual(["own prompt"]);
    procs = [paneA];
    clock += 5000;
    expect(await prompts(reader)).toEqual(["own prompt"]);
    expect(reader.located?.key).toBe(A);
    reader.close();
  });

  it("is ambiguous rather than guessing when another Codex in the folder could have written every candidate", async () => {
    const paneB: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S - 60_000 };
    await rollout(B, S + 70_000);
    const result = await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, paneB]), now));
    expect(result).toMatchObject({ ambiguous: expect.stringContaining("Another Codex agent works in this folder") });
  });

  it("excludes rollouts other panes hold open or resume, then follows this pane's newest (a /new after the other started)", async () => {
    const bPath = await rollout(B, S + 70_000);
    await rollout(A, S + 10_000);
    await rollout(C, S + 90_000);
    // B holds its rollout open, so it is accounted for; C (created after B started) is then A's.
    const paneB: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S + 60_000, fds: [bPath] };
    expect(keyOf(await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, paneB]), now)))).toBe(C);
    // B resumed by id but holds nothing open: B's file is B's, but B could have started C since (a /new), so C is not
    // A's; A stays on A's file, created before B started.
    const resumedB: FakeProcess = { ...paneB, argv: ["codex", "resume", B], fds: [] };
    expect(keyOf(await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, resumedB]), now)))).toBe(A);
  });

  it("ignores background daemons (no terminal) and counts a wrapper with its native child once, by the child's open file", async () => {
    const bPath = await rollout(B, S + 70_000);
    await rollout(A, S + 10_000);
    const daemon: FakeProcess = { pid: 300, ppid: 1, tty: 0, cwd, argv: ["/x/app-server-daemon/bin/codex", "app-server"], startMs: S - 3_600_000 };
    const wrapper: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["codex"], startMs: S + 60_000 };
    const native: FakeProcess = { pid: 201, ppid: 200, cwd, argv: ["/x/standalone/bin/codex"], startMs: S + 60_100, fds: [bPath] };
    // B's group holds B open, the daemon is not a peer: no unaccounted Codex, so A's newest free rollout is A.
    expect(keyOf(await locateCodex({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, daemon, wrapper, native]), now)))).toBe(A);
  });

  it("takes the rollout the pane's own process (or its native child) holds open, whatever its age", async () => {
    const old = await rollout(A, now - 30 * 86_400_000);
    await rollout(B, S + 70_000);
    const child: FakeProcess = { pid: 101, ppid: 100, cwd, argv: ["/x/standalone/bin/codex"], startMs: S + 100, fds: ["/dev/pts/3", old] };
    expect(await locateCodex({ cwd, processes: [asProcess(paneA), asProcess(child)] }, cwd, deps(fakeProc([paneA, child]), now)))
      .toEqual({ path: old, key: A, format: "jsonl", match: "exact" });
  });

  it("finds `codex resume <id>` in a date folder outside the recent window, and never substitutes a recent session", async () => {
    const old = await rollout("00000000-0000-4000-8000-000000000003", now - 30 * 86_400_000);
    await rollout("00000000-0000-4000-8000-000000000002", S + 10_000);
    const resumed: FakeProcess = { ...paneA, argv: ["codex", "resume", "00000000-0000-4000-8000-000000000003"] };
    expect(await locateCodex({ cwd, processes: [asProcess(resumed)] }, cwd, deps(fakeProc([resumed]), now)))
      .toEqual({ path: old, key: "00000000-0000-4000-8000-000000000003", format: "jsonl", match: "exact" });
    const missing: FakeProcess = { ...paneA, argv: ["codex", "resume", "00000000-0000-4000-8000-000000000009"] };
    expect(await locateCodex({ cwd, processes: [asProcess(missing)] }, cwd, deps(fakeProc([missing]), now)))
      .toMatchObject({ ambiguous: expect.stringContaining("resume 00000000-0000-4000-8000-000000000009") });
    // Archived sessions count too.
    const archived = join(home, ".codex/archived_sessions", "rollout-2026-10-01T00-00-00-00000000-0000-4000-8000-000000000004.jsonl");
    await touch(archived, "", now - 1000);
    expect(await findCodexRollout(home, "00000000-0000-4000-8000-000000000004", now)).toBe(archived);
  });

  it("uses Herdr's thread id only for an interactive thread of this folder that no other agent holds", async () => {
    const vscode = await rollout(B, S + 70_000, { originator: "codex_exec", source: "exec" });
    await rollout(A, S + 10_000);
    const facts = (value: string): PaneFacts => ({ cwd, sessionRef: { kind: "id", value }, processes: [asProcess(paneA)] });
    // A `codex exec` thread is not this pane's, even if Herdr names it: the heuristic picks A.
    expect(keyOf(await locateCodex(facts(B), cwd, deps(fakeProc([paneA]), now)))).toBe(A);
    expect(vscode).toContain(B);
    const sub = await rollout(C, S + 80_000, { threadSource: "subagent" });
    expect(sub).toContain(C);
    expect(keyOf(await locateCodex(facts(C), cwd, deps(fakeProc([paneA]), now)))).toBe(A);
    // A CLI thread of this folder that Herdr names is taken exactly, even an old one.
    const older = await rollout("00000000-0000-4000-8000-00000000000d", now - 20 * 86_400_000);
    expect(await locateCodex(facts("00000000-0000-4000-8000-00000000000d"), cwd, deps(fakeProc([paneA]), now))).toEqual({ path: older, key: "00000000-0000-4000-8000-00000000000d", format: "jsonl", match: "exact" });
  });

  it("without /proc, another Herdr Codex agent in the same folder makes the newest-file guess ambiguous", async () => {
    await rollout(A, S + 10_000);
    const noProc: ProcFs = { platform: "darwin", readdir: async () => [], readFile: async () => { throw new Error("no"); }, readlink: async () => { throw new Error("no"); } };
    const facts: PaneFacts = { cwd, processes: [{ pid: 100, name: "codex", argv: ["codex"] }], otherAgents: [{ terminalId: "t2", kind: "codex", cwd }] };
    expect(await locateCodex(facts, cwd, deps(noProc, now))).toMatchObject({ ambiguous: expect.any(String) });
    // Once seen here, it stays a possible writer of files created while it was here, even after it leaves.
    expect(await locateCodex({ ...facts, otherAgents: [{ terminalId: "t2", kind: "codex", cwd: "/elsewhere" }] }, cwd, deps(noProc, now))).toMatchObject({ ambiguous: expect.any(String) });
    history.clear();
    expect(keyOf(await locateCodex({ ...facts, otherAgents: [{ terminalId: "t2", kind: "codex", cwd: "/elsewhere" }] }, cwd, deps(noProc, now)))).toBe(A);
  });
});

describe("DSH: a pane never takes another DSH's session", () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);
  const S = now - 600_000;
  const cwd = "/work/demo";
  const session = async (id: string, createdMs: number, mtimeMs = now - 1000) => {
    const header = `${JSON.stringify({ type: "session", version: 4, id, createdAt: createdMs, cwd })}\n`;
    await touch(join(home, ".dsh/sessions/--work-demo--", id, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(header)), mtimeMs);
  };
  const paneA: FakeProcess = { pid: 100, ppid: 10, cwd, argv: ["node", "/usr/bin/dsh", "--profile", "web-tui"], comm: "MainThread", startMs: S };
  const sessionWith = async (id: string, createdMs: number, prompt: string, mtimeMs: number) => {
    const lines = [{ type: "session", version: 4, id, createdAt: createdMs, cwd }, DSH_PROMPT(prompt, createdMs + 1000)].map((line) => `${JSON.stringify(line)}\n`).join("");
    await touch(join(home, ".dsh/sessions/--work-demo--", id, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(lines)), mtimeMs);
  };

  it("keeps pane A on its session when pane B, started later, writes a newer one; ambiguous when B started first", async () => {
    await session("sess-a", S + 10_000);
    await session("sess-b", S + 70_000);
    const later: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["node", "/usr/bin/dsh"], comm: "MainThread", startMs: S + 60_000 };
    expect(keyOf(await locateDsh({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, later]), now)))).toBe("sess-a");
    // Alone in the folder, with no other DSH ever seen there: its newest session (a /new in the same pane).
    history.clear();
    expect(keyOf(await locateDsh({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA]), now)))).toBe("sess-b");
    const earlier: FakeProcess = { ...later, startMs: S - 60_000 };
    expect(await locateDsh({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, earlier]), now))).toMatchObject({ ambiguous: expect.stringContaining("Another DSH agent") });
    // A peer that resumed by id owns that session, but could have created any later one: still ambiguous, never sess-b.
    const resumed: FakeProcess = { ...earlier, argv: ["node", "/usr/bin/dsh", "--resume", "sess-b"] };
    expect(await locateDsh({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, resumed]), now))).toMatchObject({ ambiguous: expect.any(String) });
  });

  it("stays on this pane's session after the peer that created a newer one exits (reader)", async () => {
    let procs: FakeProcess[] = [paneA, { pid: 200, ppid: 20, cwd, argv: ["node", "/usr/bin/dsh"], comm: "MainThread", startMs: S + 60_000 }];
    await sessionWith("own-chat", S + 10_000, "OWN pane A prompt", now - 1000);
    let clock = now;
    const reader = new AgentTranscriptReader({ id: "dsh", label: "DSH", mapper: mapDshRecord,
      locate: async () => locateDsh({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc(procs), clock)) }, readerPane("dsh-tui", cwd), cwd, () => clock);
    expect(await prompts(reader)).toEqual(["OWN pane A prompt"]);
    await sessionWith("peer-new", S + 300_000, "PEER B new session prompt", clock + 1000);
    clock += 5000;
    expect(await prompts(reader)).toEqual(["OWN pane A prompt"]);
    procs = [paneA];
    for (let step = 0; step < 3; step++) { clock += 5000; expect(await prompts(reader)).toEqual(["OWN pane A prompt"]); }
    clock += 8 * 24 * 3600_000;
    expect(await prompts(reader)).toEqual(["OWN pane A prompt"]);
    expect(reader.located?.key).toBe("own-chat");
    reader.close();
  });

  it("never switches to a new session an older peer starts (the peer's /new)", async () => {
    const peer: FakeProcess = { pid: 200, ppid: 20, cwd, argv: ["node", "/usr/bin/dsh"], comm: "MainThread", startMs: S - 60_000 };
    await session("peer-old", S - 50_000);
    await session("own-chat", S + 10_000);
    await session("peer-new", S + 120_000, now);
    expect(await locateDsh({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, peer]), now))).toMatchObject({ ambiguous: expect.any(String) });
    // A separate situation: the peer started after this pane. This pane keeps own-chat, created before the peer started,
    // and never takes peer-new.
    history.clear();
    const laterPeer: FakeProcess = { ...peer, startMs: S + 60_000 };
    expect(keyOf(await locateDsh({ cwd, processes: [asProcess(paneA)] }, cwd, deps(fakeProc([paneA, laterPeer]), now)))).toBe("own-chat");
  });
});

function readerPane(kind: string, cwd: string): PaneObservation {
  return {
    terminalId: "term-1", herdrSession: null, paneId: () => "w1:p1", signal: new AbortController().signal,
    request: async (method) => {
      if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: "term-1", pane_id: "w1:p1", agent: kind, cwd }] };
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "w1:p1", foreground_process_group_id: null, foreground_processes: [] } };
      throw new Error(`unexpected ${method}`);
    },
  };
}

describe("the reader with an ambiguous lookup", () => {
  const pane = (): PaneObservation => ({
    terminalId: "term-1", herdrSession: null, paneId: () => "w1:p1", signal: new AbortController().signal,
    request: async (method) => {
      if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: "term-1", pane_id: "w1:p1", agent: "codex", cwd: "/work/demo" }] };
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "w1:p1", foreground_process_group_id: null, foreground_processes: [] } };
      throw new Error(`unexpected ${method}`);
    },
  });

  it("explains why nothing is shown, and keeps following a file it already found", async () => {
    let clock = 0;
    let result: LocateResult = { ambiguous: "Another Codex agent works in this folder…" };
    const reader = new AgentTranscriptReader({ id: "codex", label: "Codex", mapper: mapClaudeRecord, locate: async () => result }, pane(), "/work/demo", () => clock);
    const waiting = await reader.snapshot();
    expect(waiting.items).toMatchObject([{ type: "notification", message: "Another Codex agent works in this folder…" }]);
    clock += 2000;
    expect((await reader.snapshot()).items).toHaveLength(1);
    result = { path: agentFixture("claude-session.jsonl"), key: "c", format: "jsonl", match: "heuristic" };
    clock += 2000;
    const found = await reader.snapshot();
    expect(found.items[0]).toMatchObject({ type: "user_message" });
    result = { ambiguous: "Another Codex agent works in this folder…" };
    clock += 5000;
    expect((await reader.snapshot()).items).toEqual(found.items);
    expect(reader.located?.key).toBe("c");
    reader.close();
  });
});

// ---------------------------------------------------------------------------------------------------------------- Cursor

type Sqlite = { DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { run(...values: unknown[]): unknown }; close(): void } };

function varint(value: number): number[] {
  const out: number[] = [];
  while (value >= 0x80) { out.push((value & 0x7f) | 0x80); value = Math.floor(value / 128); }
  out.push(value);
  return out;
}

/** Write a Cursor-shaped store: message blobs, a protobuf root listing them (field 1) plus other fields, and the meta row. */
async function writeCursorStore(path: string, messages: unknown[], extraBlobs: Buffer[] = []): Promise<void> {
  const sqlite = await import(["node", "sqlite"].join(":")) as Sqlite;
  const db = new sqlite.DatabaseSync(path);
  db.exec("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);");
  const insert = db.prepare("INSERT OR REPLACE INTO blobs (id, data) VALUES (?, ?)");
  const root: number[] = [];
  for (const data of [...messages.map((message) => Buffer.from(JSON.stringify(message))), ...extraBlobs]) {
    const id = createHash("sha256").update(data).digest();
    insert.run(id.toString("hex"), data);
    root.push(0x0a, 32, ...id);
  }
  root.push(0x28, 1, 0xd0, 0x01, 0x05); // field 5 (varint) and field 26 (varint), as real roots carry
  const rootData = Buffer.from(root);
  const rootId = createHash("sha256").update(rootData).digest("hex");
  insert.run(rootId, rootData);
  const meta = { agentId: "chat-1", latestRootBlobId: rootId, name: "Shell Command Echo", createdAt: 1796517968801 };
  db.prepare("INSERT INTO meta (key, value) VALUES ('0', ?)").run(Buffer.from(JSON.stringify(meta)).toString("hex"));
  db.close();
}

describe("Cursor: the chat from store.db, with tool results", () => {
  const fixture = async () => (JSON.parse(await readFile(agentFixture("cursor-store-messages.json"), "utf8")) as { messages: unknown[] }).messages;
  const build = async (source: CursorChatSource) => {
    const read = await source.read();
    const builder = new TimelineBuilder("cursor:chat-1");
    for (const { value, key } of read.records) mapCursorRecord(builder, value, key);
    return { read, built: builder.build() };
  };

  it("maps prompts, replies and tool calls with their results, failures and stopped calls; skips the system and context messages", async () => {
    const store = join(home, "store.db");
    // One non-message blob in the list (Cursor also lists binary blobs) is skipped.
    await writeCursorStore(store, await fixture(), [Buffer.from([0x0a, 0x20, 0x01])]);
    const { read, built } = await build(new CursorChatSource(store, join(home, "missing.jsonl")));
    expect(read.whole).toBe(true);
    expect(summarize(built)).toEqual([
      "user: Run the shell command: echo hello-from-cursor > note.txt . Then reply with one word: done.",
      "tool Shell [completed] shell",
      "assistant: done",
      "user: Delete the build folder.",
      "tool Shell [failed] shell",
      "tool Read [failed] read",
      "assistant: I could not delete it.",
      "user: Run the long test suite.",
      // No result before the next prompt: that turn was stopped.
      "tool Shell [canceled] shell",
      "user: Never mind, list the files.",
      "tool Glob [completed] search",
      "assistant: One file: note.txt.",
    ]);
    const shells = built.items.filter((item) => item.type === "tool_call" && item.name === "Shell") as Array<Extract<(typeof built.items)[number], { type: "tool_call" }>>;
    expect(shells[0]!.detail).toMatchObject({ type: "shell", command: "echo hello-from-cursor > note.txt", output: expect.stringContaining("Exit code: 0"), exitCode: 0 });
    expect(shells[1]!.detail).toMatchObject({ type: "shell", output: expect.stringContaining("Permission denied"), exitCode: 1 });
  });

  it("adds the transcript's trailing turn end, rereads only after a change, keeps rows on a later failure, and falls back to the transcript", async () => {
    const store = join(home, "chat", "store.db");
    const transcript = join(home, "chat.jsonl");
    await mkdir(join(home, "chat"), { recursive: true });
    const messages = (await fixture()).slice(0, 6);
    await writeCursorStore(store, messages);
    await writeFile(transcript, `${JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "x" }] } })}\n${JSON.stringify({ type: "turn_ended", status: "aborted" })}\n`);
    const source = new CursorChatSource(store, transcript);
    const first = await build(source);
    expect(summarize(first.built).at(-1)).toBe("notice(warning): Turn aborted.");
    expect(first.built.lastTurnEnd).toBe("aborted");
    // Unchanged: nothing read.
    expect((await source.read()).records).toEqual([]);
    // The store becomes unreadable after it was read once: no records (rows stay), not a switch to the transcript.
    await writeFile(store, "not a database");
    await utimes(store, new Date(), new Date(Date.now() + 5000));
    expect(await source.read()).toMatchObject({ records: [] });
    expect(source.storeProblem).toBeTruthy();
    // A store that never worked: the transcript is read instead.
    const fresh = new CursorChatSource(join(home, "chat", "store.db"), transcript);
    const fallback = await fresh.read();
    expect(fallback.records.map((record) => record.value.type ?? record.value.role)).toEqual(["user", "turn_ended"]);
    // No store yet at all: the transcript too.
    expect((await new CursorChatSource(join(home, "none", "store.db"), transcript).read()).records).toHaveLength(2);
  });

  it("reads the root's message list and rejects what is not a protobuf message", () => {
    const id = Buffer.alloc(32, 7);
    expect(cursorRootMessageIds(Buffer.from([0x0a, 32, ...id, 0x12, 2, 1, 2, 0x0a, 32, ...id]))).toEqual([id.toString("hex"), id.toString("hex")]);
    expect(() => cursorRootMessageIds(Buffer.from([0x0b, 1]))).toThrow();
  });
});
