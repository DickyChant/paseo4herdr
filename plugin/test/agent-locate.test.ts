import { appendFile, copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cursorChatsDir, mapCursorRecord } from "../server/harness/agents/cursor.js";
import { locateClaude, locateCodex, locateCursor, locateDsh, type LocateDeps, type LocatedTranscript } from "../server/harness/agents/locate.js";
import { argValue, runsProgram, type PaneFacts, type ProcFs } from "../server/harness/agents/process.js";
import { AgentTranscriptReader, type TranscriptAgentSpec } from "../server/harness/agents/reader.js";
import { mapClaudeRecord } from "../server/harness/agents/claude.js";
import { expectPrompt } from "../server/harness/agents/prompts.js";
import type { PaneObservation } from "../server/harness/types.js";
import { agentFixture } from "./agent-fixture-helpers.js";

let home: string;
const saved: Record<string, string | undefined> = {};
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-locate-"));
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "DSH_HOME"]) { saved[name] = process.env[name]; delete process.env[name]; }
});
afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  await rm(home, { recursive: true, force: true });
});

const noProc: ProcFs = { readFile: async () => { throw new Error("no"); }, readlink: async () => { throw new Error("no"); }, readdir: async () => [], platform: "linux" };
const deps = (overrides: Partial<LocateDeps> = {}): LocateDeps => ({ home, fs: noProc, now: Date.now, ...overrides });
const facts = (overrides: Partial<PaneFacts> = {}): PaneFacts => ({ cwd: "/work/demo", processes: [], ...overrides });
const proc = (name: string, startMs: number, extra: { argv?: string[]; cwd?: string; pid?: number } = {}) =>
  ({ pid: extra.pid ?? 4242, name, argv: extra.argv ?? [name], cwd: extra.cwd ?? "/work/demo", startMs });

async function touch(path: string, content: string, mtimeMs: number): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
  await utimes(path, mtimeMs / 1000, mtimeMs / 1000);
}

describe("locating session files", () => {
  it("Claude: Herdr's session id names the file, in the cwd's project or any other", async () => {
    const id = "ec9b4ca3-1107-467f-aa1d-68da68011629";
    const ref = { kind: "id", value: id };
    const expected = join(home, ".claude/projects/-work-demo", `${id}.jsonl`);
    // Not written yet: the expected path.
    expect(await locateClaude(facts({ sessionRef: ref }), "/work/demo", deps())).toEqual({ path: expected, key: id, format: "jsonl", match: "exact" });
    const elsewhere = join(home, ".claude/projects/-other-dir", `${id}.jsonl`);
    await touch(elsewhere, "", Date.now());
    expect((await locateClaude(facts({ sessionRef: ref }), "/work/demo", deps()))?.path).toBe(elsewhere);
    await touch(expected, "", Date.now());
    expect((await locateClaude(facts({ sessionRef: ref }), "/work/demo", deps()))?.path).toBe(expected);
  });

  it("Claude without a session id: the newest transcript of the cwd since the process started", async () => {
    const start = Date.now() - 60_000;
    const dir = join(home, ".claude/projects/-work-demo");
    await touch(join(dir, "old.jsonl"), "", start - 3_600_000);
    expect(await locateClaude(facts({ processes: [proc("claude", start)] }), "/work/demo", deps())).toBeNull();
    await touch(join(dir, "new.jsonl"), "", start + 1000);
    expect(await locateClaude(facts({ processes: [proc("claude", start)] }), "/work/demo", deps())).toMatchObject({ key: "new", match: "heuristic" });
  });

  it("Codex: the newest rollout for the process's cwd written since it started; `resume <id>` wins", async () => {
    const now = Date.now();
    const start = now - 120_000;
    const day = (at: number) => { const d = new Date(at); return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`; };
    const dir = join(home, ".codex/sessions", day(now));
    const meta = (id: string, cwd: string) => `${JSON.stringify({ type: "session_meta", payload: { id, cwd, timestamp: new Date(start).toISOString() } })}\n`;
    const mine = "01a248cf-c3f6-78b3-981a-2ff7a9e946af";
    const other = "01a248cf-0000-7000-8000-000000000002";
    const stale = "01a248cf-0000-7000-8000-000000000003";
    await touch(join(dir, `rollout-x-${mine}.jsonl`), meta(mine, "/work/demo"), start + 5000);
    await touch(join(dir, `rollout-y-${other}.jsonl`), meta(other, "/elsewhere"), start + 9000);
    await touch(join(dir, `rollout-z-${stale}.jsonl`), meta(stale, "/work/demo"), start - 3_600_000);
    const process = proc("codex", start);
    expect(await locateCodex(facts({ processes: [process] }), "/work/demo", deps({ now: () => now }))).toMatchObject({ key: mine, match: "heuristic" });
    const resumed = proc("codex", start, { argv: ["codex", "resume", stale] });
    expect(await locateCodex(facts({ processes: [resumed] }), "/work/demo", deps({ now: () => now }))).toMatchObject({ key: stale, match: "exact" });
    expect(await locateCodex(facts({ processes: [proc("codex", now + 60_000)] }), "/work/demo", deps({ now: () => now }))).toBeNull();
  });

  it("Cursor: the chat whose store.db the process holds open; else the newest chat of the folder", async () => {
    const chatId = "9ac01d50-6873-42c3-86a7-fdbd08557b02";
    const chatDir = join(cursorChatsDir("/work/demo", home), chatId);
    await mkdir(chatDir, { recursive: true });
    await writeFile(join(chatDir, "meta.json"), JSON.stringify({ cwd: "/work/demo", title: "Shell Command Echo", updatedAtMs: Date.now() }));
    const fs: ProcFs = { ...noProc, readdir: async (path) => (path === "/proc/77/fd" ? ["30", "31"] : []),
      readlink: async (path) => (path === "/proc/77/fd/30" ? join(chatDir, "store.db") : "/dev/null") };
    const located = await locateCursor(facts({ processes: [proc("MainThread", Date.now() - 1000, { pid: 77, argv: ["/home/u/.local/bin/cursor-agent", "--use-system-ca", "index.js"] })] }), "/work/demo", deps({ fs }));
    expect(located).toEqual({ path: join(chatDir, "store.db"), key: chatId, format: "cursor-store", match: "exact", title: "Shell Command Echo", transcript: join(home, ".cursor/projects/work-demo/agent-transcripts", chatId, `${chatId}.jsonl`) });
    const fallback = await locateCursor(facts({ processes: [proc("cursor-agent", Date.now() - 1000)] }), "/work/demo", deps());
    expect(fallback).toMatchObject({ key: chatId, match: "heuristic" });
  });

  it("DSH: the agent process under a supervisor, its DSH_HOME, and the newest session since it started", async () => {
    const start = Date.now() - 60_000;
    const dshHomeDir = join(home, "custom-dsh");
    const sessions = join(dshHomeDir, "sessions", "--work-demo--");
    await touch(join(sessions, "old-session-id", "session.v4.jsonl.zstd"), "", start - 3_600_000);
    await touch(join(sessions, "session-new-session-id", "session.v4.jsonl.zstd"), "", start + 2000);
    const fs: ProcFs = { ...noProc, readFile: async (path) => { if (path === "/proc/9/environ") return `A=1\0DSH_HOME=${dshHomeDir}\0`; throw new Error("no"); } };
    const supervisor = proc("MainThread", start - 1000, { pid: 8, argv: ["node", "/x/runtime.mjs", "serve"] });
    const dsh = proc("MainThread", start, { pid: 9, argv: ["node", "/usr/bin/dsh", "--profile", "web-tui"] });
    expect(await locateDsh(facts({ processes: [supervisor, dsh] }), "/work/demo", deps({ fs }))).toMatchObject({ key: "new-session-id", format: "zstd", match: "heuristic" });
  });

  it("recognises agent programs by kernel name, argv0 or Node script, and reads flag values", () => {
    expect(runsProgram(proc("MainThread", 0, { argv: ["node", "/usr/lib/node_modules/.bin/dsh", "--x"] }), "dsh")).toBe(true);
    expect(runsProgram(proc("codex", 0), "codex")).toBe(true);
    expect(runsProgram(proc("zsh", 0, { argv: ["-zsh"] }), "codex")).toBe(false);
    expect(argValue(["a", "--resume", "x"], "--resume")).toBe("x");
    expect(argValue(["a", "--resume=y"], "--resume")).toBe("y");
  });
});

function fakePane(): PaneObservation {
  return {
    terminalId: "term-1", herdrSession: null, paneId: () => "w1:p1", signal: new AbortController().signal,
    request: async (method) => {
      if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: "term-1", pane_id: "w1:p1", agent: "claude", cwd: "/work/demo" }] };
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "w1:p1", foreground_process_group_id: null, foreground_processes: [] } };
      throw new Error(`unexpected ${method}`);
    },
  };
}

describe("the pane-following reader", () => {
  it("follows the file as it grows, claims a submitted prompt, and moves to a new session file with a notice", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-reader-"));
    try {
      const first = join(dir, "a.jsonl");
      const second = join(dir, "b.jsonl");
      await copyFile(agentFixture("claude-session.jsonl"), first);
      let target: LocatedTranscript = { path: first, key: "a", format: "jsonl", match: "exact" };
      let clock = 0;
      const spec: TranscriptAgentSpec = { id: "claude", label: "Claude Code", mapper: mapClaudeRecord, locate: async () => target };
      const pane = fakePane();
      const reader = new AgentTranscriptReader(spec, pane, "/work/demo", () => clock);
      const initial = await reader.snapshot();
      expect(initial.items).toHaveLength(11);
      expect(initial.items[0]!.id).toBe("claude:a:88358840-8287-4599-bb40-55ec15acdb43:user");
      expect(initial.extendsPrevious(initial)).toBe(true);

      expectPrompt(pane.request, "term-1", "Next question", "client-9");
      await appendFile(first, ` text"}]},"uuid":"x1"}\n${JSON.stringify({ type: "user", uuid: "x2", message: { role: "user", content: "Next question" } })}\n`);
      const grown = await reader.snapshot();
      expect(grown.items.slice(-2)).toMatchObject([{ type: "assistant_message", text: "partial text" }, { type: "user_message", text: "Next question", clientMessageId: "client-9" }]);
      // Rows already built keep their ids and content.
      expect(grown.items.slice(0, 11)).toEqual(initial.items);

      await writeFile(second, `${JSON.stringify({ type: "user", uuid: "y1", message: { role: "user", content: "Fresh start" } })}\n`);
      target = { path: second, key: "b", format: "jsonl", match: "exact" };
      // Within the relocate interval the old file is still followed.
      expect((await reader.snapshot()).items).toHaveLength(13);
      clock += 5000;
      const moved = await reader.snapshot();
      expect(moved.items.map((item) => item.type)).toEqual(["notification", "user_message"]);
      expect(moved.items[0]).toMatchObject({ message: expect.stringContaining("moved to another session (b)") });
      expect(moved.items[1]!.id).toBe("claude:b:y1:user");
      expect(reader.located?.path).toBe(second);
      reader.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("follows a transcript its writer rewrites in place (Cursor) without duplicating or losing rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-reader-"));
    try {
      const path = join(dir, "chat.jsonl");
      const line = (value: unknown) => `${JSON.stringify(value)}\n`;
      const user = (text: string) => line({ role: "user", message: { content: [{ type: "text", text: `<timestamp>Sunday</timestamp>\n<user_query>\n${text}\n</user_query>` }] } });
      const assistant = (text: string) => line({ role: "assistant", message: { content: [{ type: "text", text }] } });
      const aborted = line({ type: "turn_ended", status: "aborted", error: "User aborted/interrupted manually." });
      await writeFile(path, user("pong?") + assistant("pong") + aborted);
      const spec: TranscriptAgentSpec = { id: "cursor", label: "Cursor", mapper: mapCursorRecord, locate: async () => ({ path, key: "c1", format: "jsonl-document", match: "exact" }) };
      const pane = fakePane();
      const reader = new AgentTranscriptReader(spec, pane, "/work/demo", () => 0);
      const first = await reader.snapshot();
      expect(first.items.map((item) => item.id)).toEqual(["cursor:c1:m1:user", "cursor:c1:m2:assistant", "cursor:c1:m2e:notice"]);
      expect(first).toMatchObject({ turnState: "idle", lastTurnEnd: "aborted" });

      // The next turn: Cursor drops the `turn_ended` line and writes the prompt where it was (a shorter or longer file).
      expectPrompt(pane.request, "term-1", "ping?", "client-1");
      await writeFile(path, user("pong?") + assistant("pong") + user("ping?"));
      const next = await reader.snapshot();
      expect(next.items.slice(0, 2)).toEqual(first.items.slice(0, 2));
      expect(next.items.at(-1)).toMatchObject({ id: "cursor:c1:m3:user", text: "ping?", clientMessageId: "client-1" });
      expect(next.turnState).toBe("working");

      // A partial last line waits; the rebuilt prompt row keeps its claimed clientMessageId.
      await writeFile(path, user("pong?") + assistant("pong") + user("ping?") + assistant("ping") + `{"type":"turn_en`);
      const done = await reader.snapshot();
      expect(done.items.slice(2)).toMatchObject([{ id: "cursor:c1:m3:user", clientMessageId: "client-1" }, { id: "cursor:c1:m4:assistant", text: "ping" }]);
      // Unchanged file: nothing is read again.
      expect((await reader.snapshot()).items).toEqual(done.items);
      reader.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("starts empty until the agent writes its first session file", async () => {
    let clock = 0;
    let target: LocatedTranscript | null = null;
    const reader = new AgentTranscriptReader({ id: "codex", label: "Codex", mapper: mapClaudeRecord, locate: async () => target }, fakePane(), "/work/demo", () => clock);
    expect((await reader.snapshot()).items).toEqual([]);
    target = { path: agentFixture("claude-session.jsonl"), key: "c", format: "jsonl", match: "heuristic" };
    clock += 2000;
    const found = await reader.snapshot();
    // No "moved" notice for the first file.
    expect(found.items[0]).toMatchObject({ type: "user_message" });
    reader.close();
  });
});
