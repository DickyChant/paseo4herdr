import { appendFile, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { claudeProjectSlug, claudeTranscriptPath, mapClaudeRecord } from "../server/harness/agents/claude.js";
import { mapCodexRecord, parseCodexMeta } from "../server/harness/agents/codex.js";
import { cursorProjectSlug, cursorTranscriptPath, cursorUserText, mapCursorRecord } from "../server/harness/agents/cursor.js";
import { decodeDshFrames, dshProjectSlug, dshSessionPath, mapDshRecord } from "../server/harness/agents/dsh.js";
import { claimPrompt, expectPrompt } from "../server/harness/agents/prompts.js";
import { JsonlTail, ZstdJsonlTail } from "../server/harness/agents/source.js";
import { TimelineBuilder, toolDetail } from "../server/harness/agents/timeline.js";
import { agentFixture, mapFixture, summarize } from "./agent-fixture-helpers.js";

/** Node 22.15+ has zstd; this repo's @types/node predates it. */
const zstdCompressSync = (zlib as unknown as { zstdCompressSync: (input: Buffer) => Buffer }).zstdCompressSync;

const temps: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agent-transcripts-"));
  temps.push(dir);
  return dir;
}
afterEach(async () => { await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const tool = (built: Awaited<ReturnType<typeof mapFixture>>, name: string, nth = 0) =>
  built.items.filter((item) => item.type === "tool_call" && item.name === name)[nth] as Extract<(typeof built.items)[number], { type: "tool_call" }>;

describe("Claude Code transcript", () => {
  it("maps user, thinking, tool calls with results, commands, interrupts and compaction; skips meta, sidechain and unknown records", async () => {
    const built = await mapFixture(mapClaudeRecord, agentFixture("claude-session.jsonl"));
    expect(summarize(built)).toEqual([
      "user: Run the echo command, then say done.",
      "reasoning: I should run the command first.",
      "tool Bash [completed] shell",
      "assistant: done",
      "user: /review the parser",
      "tool Read [failed] read",
      "tool Bash [canceled] shell",
      "notice(warning): Interrupted by the user.",
      "compaction 1234",
      "notice(info): Conversation compacted; the earlier context was summarised.",
      "user: What is in this picture?\n[Image attached]",
    ]);
    expect(tool(built, "Bash").detail).toEqual({ type: "shell", command: "echo hello > note.txt", output: "" });
    expect(tool(built, "Read")).toMatchObject({ status: "failed", error: "File does not exist.", detail: { type: "read", filePath: "/work/demo/parser.ts", limit: 40 } });
    expect(built.title).toBe("Echo into a note");
    // The last record is a prompt: a turn is running.
    expect(built.turnState).toBe("working");
    expect(built.timestamps[built.items[0]!.id]).toBe("2026-12-06T00:55:56.196Z");
  });

  it("uses Claude's project slug: every non-alphanumeric character becomes a dash", () => {
    expect(claudeProjectSlug("/home/me/.herdr/work_trees/a.b")).toBe("-home-me--herdr-work-trees-a-b");
    expect(claudeTranscriptPath("/w/x", "abc", "/h")).toBe("/h/.claude/projects/-w-x/abc.jsonl");
  });

  it("tails a growing file: a torn last line waits, then completes", async () => {
    const dir = await tempDir();
    const path = join(dir, "s.jsonl");
    await copyFile(agentFixture("claude-session.jsonl"), path);
    const tail = new JsonlTail(path);
    const first = await tail.read();
    expect(first.records).toHaveLength(20);
    expect((await tail.read()).records).toHaveLength(0);
    await appendFile(path, ` there"}],"stop_reason":"end_turn"},"uuid":"30000000-0000-4000-8000-000000000001"}\n`);
    const second = await tail.read();
    expect(second.reset).toBe(false);
    expect(second.records.map((record) => record.key)).toEqual(["L21"]);
    const builder = new TimelineBuilder("t");
    for (const { value, key } of [...first.records, ...second.records]) mapClaudeRecord(builder, value, key);
    expect(summarize(builder.build()).at(-1)).toBe("assistant: partial there");
    expect(builder.build()).toMatchObject({ turnState: "idle", lastTurnEnd: "completed" });
  });

  it("reports a rewritten file as a reset and reads it from the start", async () => {
    const dir = await tempDir();
    const path = join(dir, "s.jsonl");
    await writeFile(path, `${JSON.stringify({ type: "user", uuid: "a", message: { role: "user", content: "one" } })}\n`);
    const tail = new JsonlTail(path);
    expect((await tail.read()).records).toHaveLength(1);
    await writeFile(path, `${JSON.stringify({ type: "user", uuid: "b", message: { role: "user", content: "two!" } })}\n`);
    const again = await tail.read();
    expect(again.reset).toBe(true);
    expect(again.records.map((record) => record.key)).toEqual(["L1"]);
  });
});

describe("Codex rollout", () => {
  it("maps finished items (messages, commands, file changes, MCP, reasoning, compaction) and ignores raw model tool items", async () => {
    const built = await mapFixture(mapCodexRecord, agentFixture("codex-rollout.jsonl"));
    expect(summarize(built)).toEqual([
      "user: Run echo into note.txt, then say done.",
      "assistant: Writing the note now.",
      "tool shell [completed] shell",
      "assistant: done",
      "user: Add a README and fix the typo.",
      "reasoning: Planning the two edits.",
      "tool write [completed] write",
      "tool edit [completed] edit",
      "tool docs.search [failed] unknown",
      "tool shell [failed] shell",
      "compaction",
      "notice(warning): Interrupted by the user.",
    ]);
    expect(tool(built, "shell").detail).toEqual({ type: "shell", command: "echo hello > note.txt", output: "", exitCode: 0, cwd: "/work/demo" });
    expect(tool(built, "shell", 1)).toMatchObject({ status: "failed", detail: { exitCode: 1, command: "false" } });
    expect(tool(built, "write").detail).toEqual({ type: "write", filePath: "/work/demo/README.md", content: "# Demo\n" });
    expect(tool(built, "edit").detail).toMatchObject({ type: "edit", filePath: "/work/demo/main.py", unifiedDiff: expect.stringContaining("+print('hi')") });
    expect(built).toMatchObject({ turnState: "idle", lastTurnEnd: "aborted" });
  });

  it("maps older rollouts from user_message / agent_message events and response_item tool calls", async () => {
    const built = await mapFixture(mapCodexRecord, agentFixture("codex-rollout-legacy.jsonl"));
    expect(summarize(built)).toEqual([
      "user: List the files.",
      "reasoning: Listing with ls.",
      "tool shell [completed] shell",
      "assistant: Two files: a.txt and b.txt.",
      "compaction",
    ]);
    expect(tool(built, "shell").detail).toEqual({ type: "shell", command: "ls", output: "a.txt\nb.txt\n" });
    expect(built.lastTurnEnd).toBe("completed");
  });

  it("reads the thread id and cwd from session_meta", async () => {
    const [first] = (await readFile(agentFixture("codex-rollout.jsonl"), "utf8")).split("\n");
    expect(parseCodexMeta(first!)).toMatchObject({ id: "01a248cf-c3f6-78b3-981a-2ff7a9e946af", cwd: "/work/demo" });
    expect(parseCodexMeta("{\"type\":\"event_msg\"}")).toBeUndefined();
    expect(parseCodexMeta("not json")).toBeUndefined();
  });
});

describe("Cursor CLI transcript", () => {
  it("maps prompts without Cursor's wrappers, text and tool calls, and turn ends", async () => {
    const built = await mapFixture(mapCursorRecord, agentFixture("cursor-transcript.jsonl"));
    expect(summarize(built)).toEqual([
      "user: Run the shell command: echo hello-from-cursor > note.txt . Then reply with one word: done.",
      "tool Shell [completed] shell",
      "assistant: done",
      "user: Read the parser and list its exports.\n[Image]",
      "assistant: Reading parser.ts first.",
      "tool Read [completed] read",
      "tool Grep [completed] search",
      // Still open when the turn was aborted.
      "tool Shell [canceled] shell",
      "notice(warning): Turn aborted.",
      "user: Try again.",
      "error: The turn ended with an error: rate limited",
    ]);
    expect(tool(built, "Grep").detail).toEqual({ type: "search", query: "export", toolName: "grep" });
    expect(built).toMatchObject({ turnState: "idle", lastTurnEnd: "error" });
  });

  it("keeps the last tool call running until a later record arrives", () => {
    const builder = new TimelineBuilder("t");
    mapCursorRecord(builder, { role: "assistant", message: { content: [{ type: "tool_use", name: "Shell", input: { command: "make" } }] } }, "L1");
    expect(summarize(builder.build())).toEqual(["tool Shell [running] shell"]);
    mapCursorRecord(builder, { role: "assistant", message: { content: [{ type: "text", text: "Built." }] } }, "L2");
    expect(summarize(builder.build())).toEqual(["tool Shell [completed] shell", "assistant: Built."]);
  });

  it("uses Cursor's folder names", () => {
    expect(cursorProjectSlug("/home/me/Codes/top_width.eec/")).toBe("home-me-Codes-top-width-eec");
    expect(cursorTranscriptPath("/w/my app", "id1", "/h")).toBe("/h/.cursor/projects/w-my-app/agent-transcripts/id1/id1.jsonl");
    expect(cursorUserText("<timestamp>x</timestamp>\n<user_query>\nhi\n</user_query>")).toBe("hi");
    expect(cursorUserText("plain")).toBe("plain");
  });
});

describe("DSH session", () => {
  it("decodes concatenated zstd frames and maps prompts, reasoning, tool calls with results and the title; skips injected context", async () => {
    const built = await mapFixture(mapDshRecord, agentFixture("dsh-session.v4.jsonl.zstd"), { zstd: true });
    expect(summarize(built)).toEqual([
      "user: Count the lines in notes.md.",
      "reasoning: Use wc.",
      "assistant: Counting now.",
      "tool bash [completed] shell",
      "tool read [failed] read",
      "assistant: notes.md has 12 lines.",
      "notice(info): Teammate finished.\n(details)",
    ]);
    expect(tool(built, "bash").detail).toEqual({ type: "shell", command: "wc -l notes.md", output: "12 notes.md" });
    expect(tool(built, "read")).toMatchObject({ error: "ENOENT", detail: { type: "read", filePath: "/work/demo/missing.md" } });
    expect(built).toMatchObject({ title: "Count lines in notes", turnState: "idle", lastTurnEnd: "completed" });
  });

  it("leaves a torn final frame for the next read", async () => {
    const torn = await readFile(agentFixture("dsh-session-torn.v4.jsonl.zstd"));
    const whole = await readFile(agentFixture("dsh-session.v4.jsonl.zstd"));
    const decoded = decodeDshFrames(torn);
    expect(decoded.consumedBytes).toBe(whole.length);
    expect(decoded.text.trim().split("\n")).toHaveLength(18);

    const dir = await tempDir();
    const path = join(dir, "session.v4.jsonl.zstd");
    await writeFile(path, torn);
    const tail = new ZstdJsonlTail(path);
    expect((await tail.read()).records).toHaveLength(18);
    // The writer finishes: the file now holds the complete frame instead of the torn one.
    const next = zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "turn/start", seq: 17, time: 1, data: { turn: 2 } })}\n`));
    await writeFile(path, Buffer.concat([whole, next]));
    const more = await tail.read();
    expect(more.reset).toBe(false);
    expect(more.records.map((record) => record.value.type)).toEqual(["turn/start"]);
  });

  it("uses DSH's session folder layout", () => {
    expect(dshProjectSlug("/home/ubuntu")).toBe("--home-ubuntu--");
    expect(dshSessionPath("/home/ubuntu", "abc", "/d")).toBe("/d/sessions/--home-ubuntu--/abc/session.v4.jsonl.zstd");
  });
});

describe("shared timeline builder", () => {
  it("maps tool names across agents to Paseo tool details", () => {
    expect(toolDetail("Bash", { command: "ls" }, "out")).toEqual({ type: "shell", command: "ls", output: "out" });
    expect(toolDetail("shell", { command: ["/bin/zsh", "-lc", "echo hi"] })).toMatchObject({ type: "shell", command: "echo hi" });
    expect(toolDetail("Edit", { file_path: "/a", old_string: "x", new_string: "y" })).toEqual({ type: "edit", filePath: "/a", oldString: "x", newString: "y" });
    expect(toolDetail("Write", { file_path: "/a", content: "c" })).toEqual({ type: "write", filePath: "/a", content: "c" });
    expect(toolDetail("WebFetch", { url: "https://example.com" })).toMatchObject({ type: "fetch", url: "https://example.com" });
    expect(toolDetail("Task", { description: "d", subagent_type: "x" })).toMatchObject({ type: "sub_agent", description: "d" });
    expect(toolDetail("mystery", { a: 1, data: "blob", nested: { x: 1 } }, "o")).toEqual({ type: "unknown", input: { a: 1 }, output: "o" });
  });

  it("gives a submitted prompt's transcript row its clientMessageId once, and a withdrawn prompt none", () => {
    const request = async () => ({});
    expectPrompt(request, "term-1", "hello\n  world", "client-1");
    const withdraw = expectPrompt(request, "term-1", "refused", "client-2");
    withdraw();
    const builder = new TimelineBuilder("t", { onUser: (text) => claimPrompt(request, "term-1", text) });
    builder.user("k1", "hello world");
    builder.user("k2", "hello world");
    builder.user("k3", "refused");
    const [first, second, third] = builder.build().items;
    expect(first).toMatchObject({ type: "user_message", clientMessageId: "client-1" });
    expect(second).not.toHaveProperty("clientMessageId");
    expect(third).not.toHaveProperty("clientMessageId");
    // Another terminal never sees this terminal's prompts.
    expectPrompt(request, "term-1", "mine", "client-3");
    expect(claimPrompt(request, "term-2", "mine")).toBeUndefined();
    expect(claimPrompt(request, "term-1", "mine", Date.now() + 11 * 60_000)).toBeUndefined();
  });

  it("keeps a bounded number of rows", () => {
    const builder = new TimelineBuilder("t");
    for (let index = 0; index < 6000; index++) builder.assistant(`k${index}`, `m${index}`);
    const { items } = builder.build();
    expect(items.length).toBeLessThanOrEqual(5000);
    expect(items.at(-1)).toMatchObject({ text: "m5999" });
    // Positions stay right after trimming: a late result still updates its call.
    builder.toolCall("c", "call", "Bash", { command: "ls" });
    builder.toolResult("r", "call", "done", false);
    expect(builder.build().items.at(-1)).toMatchObject({ type: "tool_call", status: "completed" });
  });
});
