import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderConnection, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { HerdrError } from "../server/herdr/client.js";
import { execHerdrRunner, gatedMachineRequest, listSavedMachines, machineAllowed, machineRequest, pollOnlySubscription, remoteInstanceId, type CliResult, type HerdrCliRunner } from "../server/herdr/machines.js";
import { MachineOverviews, includedMachines, machineProcesses, machineWorkspaces, parseSnapshot, registerMachineRpcs } from "../server/machine-overview.js";
import { remoteAdapter } from "../server/harness/remote/adapter.js";
import { createResolver } from "../server/harness/resolve.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { createHerdrProvider } from "../server/provider.js";
import { BoundSessions } from "../server/bound-sessions.js";
import { parseBinding, persistenceOf } from "../server/binding.js";
import { HERDR_BIND_OPTION } from "../shared/model.js";
import { herdrMachinesOverviewRpc, herdrMachinesListRpc } from "../shared/rpc.js";
import { ageText, machineStatusText, rowActions, toggleExcluded } from "../client/helpers.js";
import { remoteChatTitle } from "../client/actions.js";
import type { HerdrChat } from "../server/rpc.js";
import { bindHerdrChat } from "../client/actions.js";
import { createPaseoApi } from "@getpaseo/client";

/**
 * A fake `herdr` CLI: every run is recorded, and `respond` maps the argv (after `--machine <id>`) to stdout, stderr and an
 * exit status, exactly as the real CLI prints them (JSON envelopes on stdout, JSON errors on stderr with status 1).
 */
function fakeCli(respond: (args: readonly string[], machine: string | null) => Partial<CliResult> | Promise<Partial<CliResult>> | Error) {
  const calls: Array<{ args: string[]; timeoutMs: number }> = [];
  const run: HerdrCliRunner = async (args, { timeoutMs }) => {
    calls.push({ args: [...args], timeoutMs });
    const machine = args[0] === "--machine" ? args[1]! : null;
    const rest = machine ? args.slice(2) : args;
    const answer = await respond(rest, machine);
    if (answer instanceof Error) throw answer;
    return { code: 0, stdout: "", stderr: "", ...answer };
  };
  return { run, calls };
}
const ok = (id: string, result: unknown): Partial<CliResult> => ({ stdout: JSON.stringify({ id, result }) + "\n" });
const fail = (code: string, message: string): Partial<CliResult> => ({ code: 1, stderr: JSON.stringify({ error: { code, message }, id: "cli:x" }) + "\n" });

const agent = (overrides: Record<string, unknown> = {}) => ({
  agent: "claude", agent_session: { agent: "claude", kind: "id", source: "herdr:claude", value: "sess-1" },
  agent_status: "idle", completion_seq: 3, cwd: "/home/remote/project", focused: false, foreground_cwd: "/home/remote/project",
  pane_id: "w1:p1", revision: 1, state_change_seq: 3, tab_id: "w1:t1", terminal_id: "term_remote1",
  terminal_title: "✳ Remote work", terminal_title_stripped: "Remote work", workspace_id: "w1", ...overrides,
});
const pane = (overrides: Record<string, unknown> = {}) => ({
  pane_id: "w1:p1", terminal_id: "term_remote1", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent: "claude", agent_status: "idle",
  cwd: "/home/remote/project", revision: 1, ...overrides,
});
const snapshot = (agents = [agent()], panes = [pane()]) => ({
  type: "session_snapshot",
  snapshot: {
    version: "0.9.4", protocol: 22,
    workspaces: [{ workspace_id: "w1", number: 1, label: "project", focused: true, agent_status: "idle", tab_count: 1, pane_count: panes.length }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "1", focused: true, agent_status: "idle", pane_count: panes.length }],
    panes, agents,
  },
});
const machines = [
  { id: "m-fast", label: "fast", target: "fast-host", session: "default", enabled: true, selected: false },
  { id: "m-slow", label: "slow", target: "slow-host", session: "default", enabled: true, selected: false },
  { id: "m-off", label: "off", target: "off-host", session: "default", enabled: false, selected: false },
];

describe("machineRequest: socket methods as herdr --machine commands", () => {
  it("translates the reads and returns the JSON envelope's result", async () => {
    const { run, calls } = fakeCli((args) => {
      if (args.join(" ") === "agent list") return ok("cli:agent:list", { type: "agent_list", agents: [agent()] });
      if (args.join(" ") === "pane process-info --pane w1:p1") return ok("cli:pane:process_info", { type: "pane_process_info", process_info: { pane_id: "w1:p1", foreground_process_group_id: 9, foreground_processes: [{ pid: 9, name: "claude" }] } });
      if (args[0] === "api") return ok("cli:api:snapshot", snapshot());
      if (args[0] === "pane" && args[1] === "list") return ok("cli:pane:list", { type: "pane_list", panes: [pane()] });
      if (args[0] === "agent" && args[1] === "get") return ok("cli:agent:get", { type: "agent_info", agent: agent() });
      return fail("unexpected", args.join(" "));
    });
    const request = machineRequest(run, "m1");
    expect(await request("agent.list")).toMatchObject({ type: "agent_list", agents: [{ terminal_id: "term_remote1" }] });
    expect(await request("pane.process_info", { pane_id: "w1:p1" })).toMatchObject({ type: "pane_process_info" });
    expect(await request("agent.get", { target: "w1:p1" })).toMatchObject({ type: "agent_info" });
    expect(await request("pane.list")).toMatchObject({ type: "pane_list" });
    expect(await request("workspace.list")).toMatchObject({ type: "workspace_list", workspaces: [{ workspace_id: "w1" }] });
    expect(await request("tab.list")).toMatchObject({ type: "tab_list", tabs: [{ tab_id: "w1:t1" }] });
    expect(calls.map((call) => call.args.slice(0, 2))).toEqual(Array(6).fill(["--machine", "m1"]));
    expect(calls[1]!.args).toEqual(["--machine", "m1", "pane", "process-info", "--pane", "w1:p1"]);
  });

  it("wraps a pane read's plain text like the socket's pane.read", async () => {
    const { run, calls } = fakeCli(() => ({ stdout: "❯ hello\n" }));
    const result = await machineRequest(run, "m1")("pane.read", { pane_id: "w1:p1", source: "visible", strip_ansi: true });
    expect(result).toEqual({ type: "pane_read", read: { pane_id: "w1:p1", text: "❯ hello\n" } });
    expect(calls[0]!.args).toEqual(["--machine", "m1", "pane", "read", "w1:p1", "--source", "visible"]);
  });

  it("passes the prompt text as one literal argument with the prompt timeout", async () => {
    const { run, calls } = fakeCli(() => ok("cli:agent:prompt", { type: "agent_prompted", agent: agent() }));
    const text = "--wait -h\nsecond line";
    expect(await machineRequest(run, "m1")("agent.prompt", { target: "w1:p1", text })).toMatchObject({ type: "agent_prompted" });
    expect(calls[0]).toEqual({ args: ["--machine", "m1", "agent", "prompt", "w1:p1", text], timeoutMs: 15_000 });
  });

  it("sends Stop keys as named keys and refuses anything that looks like an option", async () => {
    const { run, calls } = fakeCli(() => ok("cli:request", { type: "ok" }));
    await machineRequest(run, "m1")("pane.send_keys", { pane_id: "w1:p1", keys: ["esc"] });
    expect(calls[0]!.args).toEqual(["--machine", "m1", "pane", "send-keys", "w1:p1", "esc"]);
    await expect(machineRequest(run, "m1")("pane.send_keys", { pane_id: "w1:p1", keys: ["--help"] })).rejects.toMatchObject({ code: "invalid_params" });
    expect(calls).toHaveLength(1);
  });

  it("refuses every other method before running anything (no shell text, no create, no close)", async () => {
    const { run, calls } = fakeCli(() => ok("x", {}));
    for (const method of ["pane.send_text", "agent.start", "workspace.create", "tab.create", "workspace.close", "tab.close", "events.subscribe"]) {
      await expect(machineRequest(run, "m1")(method, { pane_id: "w1:p1", text: "rm -rf /" })).rejects.toMatchObject({ code: "unsupported_remote" });
    }
    expect(calls).toEqual([]);
  });

  it("turns Herdr's JSON error into the HerdrError the socket client raises, and anything else into a plain error", async () => {
    const { run } = fakeCli((args) => (args[1] === "prompt" ? fail("agent_blocked", "agent is blocked") : { code: 2, stderr: "error: unknown machine 'zz'; use `herdr machine list`\n" }));
    const prompted = machineRequest(run, "m1")("agent.prompt", { target: "w1:p1", text: "hi" });
    await expect(prompted).rejects.toBeInstanceOf(HerdrError);
    await expect(prompted).rejects.toMatchObject({ code: "agent_blocked", message: "agent is blocked" });
    const listed = machineRequest(run, "zz")("agent.list");
    await expect(listed).rejects.not.toBeInstanceOf(HerdrError);
    await expect(listed).rejects.toThrow(/unknown machine 'zz'/);
  });

  it("refuses a machine id that would read as an option", () => {
    const { run } = fakeCli(() => ok("x", {}));
    expect(() => machineRequest(run, "--session")).toThrow(/not a saved machine id/);
    expect(() => machineRequest(run, "")).toThrow(/not a saved machine id/);
  });

  it("lists saved machines from herdr machine list --json", async () => {
    const { run, calls } = fakeCli(() => ({ stdout: JSON.stringify(machines) }));
    expect((await listSavedMachines(run)).map((machine) => [machine.id, machine.enabled])).toEqual([["m-fast", true], ["m-slow", true], ["m-off", false]]);
    expect(calls[0]!.args).toEqual(["machine", "list", "--json"]);
  });

  it("keeps a remote identity stable for the same process and changes it when the command line changes", () => {
    const info = { shell_pid: 5, foreground_processes: [{ pid: 9, name: "claude", argv: ["claude", "--resume", "x"] }] };
    expect(remoteInstanceId(9, info)).toBe(remoteInstanceId(9, structuredClone(info)));
    expect(remoteInstanceId(9, info)).not.toBe(remoteInstanceId(9, { ...info, foreground_processes: [{ pid: 9, name: "codex", argv: ["codex"] }] }));
    expect(remoteInstanceId(9, info)).not.toBe(remoteInstanceId(9, { ...info, shell_pid: 6 }));
  });

  it("gives remote sessions a subscription that announces itself once and ends on abort", async () => {
    const controller = new AbortController();
    const events: string[] = [];
    const done = (async () => { for await (const event of pollOnlySubscription(controller.signal)) events.push(event.event); })();
    await vi.waitFor(() => expect(events).toEqual(["observer.connected"]));
    controller.abort();
    await done;
    expect(events).toEqual(["observer.connected"]);
  });
});

describe("execHerdrRunner: the real process runner", () => {
  // /bin/sh stands in for the herdr binary: the runner passes the arguments through without a shell of its own.
  const run = execHerdrRunner(async () => "/bin/sh");
  it("returns stdout, stderr and the exit status of a failed run", async () => {
    expect(await run(["-c", "echo out; echo err >&2; exit 3"], { timeoutMs: 5000 })).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
    expect(await run(["-c", "printf ok"], { timeoutMs: 5000 })).toEqual({ code: 0, stdout: "ok", stderr: "" });
  });
  it("kills a run at its deadline and reports a timeout", async () => {
    await expect(run(["-c", "sleep 5"], { timeoutMs: 100 })).rejects.toThrow("No answer within 0.1 s (herdr -c sleep 5)");
  });
  it("reports an abort as HerdrError aborted", async () => {
    const controller = new AbortController();
    const pending = run(["-c", "sleep 5"], { timeoutMs: 5000, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });
  it("says so when herdr is not on the daemon's PATH", async () => {
    await expect(execHerdrRunner(async () => null)(["agent", "list"], { timeoutMs: 100 })).rejects.toThrow(/not found on the Paseo daemon's PATH/);
  });
});

describe("MachineOverviews: per-machine cache, timeouts and backoff", () => {
  it("returns a fast machine while a slow one is still answering, then shows the slow one's last list as slow", async () => {
    let clock = 0;
    let releaseSlow: (() => void) | null = null;
    const slowAnswers: Array<Partial<CliResult>> = [ok("s", snapshot([agent({ terminal_id: "term_slow" })], [pane({ terminal_id: "term_slow" })]))];
    const { run, calls } = fakeCli(async (_args, machine) => {
      if (machine === "m-slow") {
        const answer = slowAnswers.shift();
        if (answer) return answer;
        await new Promise<void>((resolve) => { releaseSlow = resolve; });
        return ok("s", snapshot());
      }
      return ok("f", snapshot());
    });
    const overviews = new MachineOverviews({ run, now: () => clock, deadlineMs: 20, minRefreshMs: 1000 });
    const first = await overviews.states(machines.slice(0, 2));
    expect(first.map((state) => [state.machine.id, state.status])).toEqual([["m-fast", "online"], ["m-slow", "online"]]);
    clock += 5000;
    const started = Date.now();
    const second = await overviews.states(machines.slice(0, 2));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(second.map((state) => [state.machine.id, state.status])).toEqual([["m-fast", "online"], ["m-slow", "slow"]]);
    // The slow machine keeps showing its last good list (taken at clock 0).
    expect(second[1]!.snapshot?.agents.map((entry) => entry.terminal_id)).toEqual(["term_slow"]);
    expect(second[1]!.updatedAt).toBe(0);
    // No second snapshot is started while one is still running.
    clock += 5000;
    await overviews.states(machines.slice(0, 2));
    expect(calls.filter((call) => call.args[1] === "m-slow")).toHaveLength(2);
    releaseSlow!();
    await vi.waitFor(async () => expect((await overviews.states(machines.slice(1, 2)))[0]!.status).toBe("online"));
  });

  it("marks a failed machine offline with its error and cached list, and waits before contacting it again", async () => {
    let clock = 0;
    let down = false;
    const { run, calls } = fakeCli(() => (down ? new Error("No answer within 10 s (herdr api snapshot)") : ok("f", snapshot())));
    const overviews = new MachineOverviews({ run, now: () => clock, deadlineMs: 50, minRefreshMs: 1000, offlineRetryMs: 30_000 });
    await overviews.states(machines.slice(0, 1));
    down = true;
    clock += 2000;
    const [offline] = await overviews.states(machines.slice(0, 1));
    expect(offline).toMatchObject({ status: "offline", error: expect.stringContaining("No answer within 10 s"), updatedAt: 0 });
    expect(offline!.snapshot?.agents).toHaveLength(1);
    clock += 10_000;
    await overviews.states(machines.slice(0, 1));
    expect(calls).toHaveLength(2);
    down = false;
    clock += 30_000;
    expect((await overviews.states(machines.slice(0, 1)))[0]).toMatchObject({ status: "online", error: null });
    expect(calls).toHaveLength(3);
  });

  it("keeps a failed machine offline while its retry is still running", async () => {
    let clock = 0;
    let calls = 0;
    const { run } = fakeCli(() => (++calls === 1 ? fail("server_unavailable", "remote Herdr server is stopped") : new Promise<Partial<CliResult>>(() => {})));
    const overviews = new MachineOverviews({ run, now: () => clock, deadlineMs: 10, offlineRetryMs: 1000 });
    expect((await overviews.states(machines.slice(0, 1)))[0]).toMatchObject({ status: "offline", updatedAt: null });
    clock += 2000;
    expect((await overviews.states(machines.slice(0, 1)))[0]).toMatchObject({ status: "offline", error: "remote Herdr server is stopped", updatedAt: null });
    expect(calls).toBe(2);
  });

  it("reports a machine whose first answer has not come yet as checking, with nothing listed", async () => {
    const { run } = fakeCli(() => new Promise<Partial<CliResult>>(() => {}));
    const [state] = await new MachineOverviews({ run, deadlineMs: 10 }).states(machines.slice(0, 1));
    expect(state).toMatchObject({ status: "checking", snapshot: null, updatedAt: null });
  });

  it("reports Herdr's own error for a machine whose server is stopped", async () => {
    const { run } = fakeCli(() => fail("server_unavailable", "remote Herdr server is stopped or incompatible"));
    const [state] = await new MachineOverviews({ run, deadlineMs: 50 }).states(machines.slice(0, 1));
    expect(state).toMatchObject({ status: "offline", error: "remote Herdr server is stopped or incompatible" });
  });

  it("includes saved, enabled machines minus the excluded ones", () => {
    expect(includedMachines(machines, []).map((machine) => machine.id)).toEqual(["m-fast", "m-slow"]);
    expect(includedMachines(machines, ["m-slow"]).map((machine) => machine.id)).toEqual(["m-fast"]);
  });
});

describe("machineWorkspaces: one machine's rows", () => {
  const chat = (overrides: Partial<HerdrChat> = {}): HerdrChat => ({ agentId: "chat-1", herdrSession: null, terminalId: "term_remote1", harness: "Remote",
    harnessId: "remote", sessionRef: null, title: null, cwd: "/home/local", lastActivityAt: "2026-12-06T10:00:00.000Z", machine: "m-fast", ...overrides });

  it("groups agents and plain terminals by workspace and tab, with machine-scoped ids and the remote provider", () => {
    const snap = parseSnapshot(snapshot([agent()], [pane(), pane({ pane_id: "w1:p2", terminal_id: "term_shell", agent: null, agent_status: "unknown", cwd: "/home/remote" })]));
    const [workspace] = machineWorkspaces(machines[0]!, snap, [], remoteAdapter, { chatCwd: "/home/local" });
    expect(workspace).toMatchObject({ workspaceId: "m-fast/w1", label: "project", cwd: "/home/remote/project" });
    const rows = workspace!.tabs[0]!.agents;
    expect(rows.map((row) => [row.terminalId, row.provider, row.plain, row.paneNumber])).toEqual([["term_remote1", "herdr-remote", false, 1], ["term_shell", null, true, 2]]);
    expect(rows[0]).toMatchObject({ machine: "m-fast", machineLabel: "fast", chatCwd: "/home/local", cwd: "/home/remote/project", attach: null, canRestart: false,
      attachCommand: "herdr --remote fast-host", status: "idle", kind: "claude", harness: "Remote" });
  });

  it("links a remote chat only on its own machine, and the newest chat owns the row", () => {
    const snap = parseSnapshot(snapshot());
    const chats = [chat(), chat({ agentId: "chat-2", lastActivityAt: "2026-12-06T11:00:00.000Z" }), chat({ agentId: "chat-other", machine: "m-slow", lastActivityAt: "2026-12-06T12:00:00.000Z" })];
    expect(machineWorkspaces(machines[0]!, snap, chats, remoteAdapter, { chatCwd: "/h" })[0]!.tabs[0]!.agents[0]!.paseoAgentId).toBe("chat-2");
    expect(machineWorkspaces(machines[1]!, snap, chats, remoteAdapter, { chatCwd: "/h" })[0]!.tabs[0]!.agents[0]!.paseoAgentId).toBe("chat-other");
  });

  it("skips a malformed entry instead of hiding the whole machine", () => {
    const snap = parseSnapshot(snapshot([agent(), { terminal_id: 5 } as never]));
    expect(snap.agents).toHaveLength(1);
  });
});

describe("herdr.machines.* RPCs", () => {
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const server = { handle: (rpc: { name: string }, handler: (input: unknown, context: unknown) => Promise<unknown>) => { handlers.set(rpc.name, handler); } };
  const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } };

  it("lists included machines, never contacts an excluded or disabled one, and contacts none when turned off", async () => {
    const { run, calls } = fakeCli((args) => (args[0] === "machine" ? { stdout: JSON.stringify(machines) } : ok("s", snapshot())));
    let settings = { showRemote: true, excluded: ["m-slow"] as string[] };
    registerMachineRpcs(server as never, { overviews: new MachineOverviews({ run, deadlineMs: 100 }), readMachineSettings: async () => settings, adapter: remoteAdapter, chatCwd: () => "/home/local" });
    const answer = herdrMachinesOverviewRpc.output.parse(await handlers.get("herdr.machines.overview")!({}, { paseo }));
    expect(answer.machines.map((machine) => [machine.id, machine.status, machine.workspaces.length])).toEqual([["m-fast", "online", 1]]);
    expect(calls.filter((call) => call.args[0] === "--machine").map((call) => call.args[1])).toEqual(["m-fast"]);
    settings = { showRemote: false, excluded: [] };
    const before = calls.length;
    expect(herdrMachinesOverviewRpc.output.parse(await handlers.get("herdr.machines.overview")!({}, { paseo }))).toMatchObject({ showRemote: false, machines: [] });
    expect(calls).toHaveLength(before);
    const list = herdrMachinesListRpc.output.parse(await handlers.get("herdr.machines.list")!({}, { paseo }));
    expect(list.machines.map((machine) => [machine.id, machine.enabled])).toEqual([["m-fast", true], ["m-slow", true], ["m-off", false]]);
    expect(calls.slice(before).every((call) => call.args[0] === "machine")).toBe(true);
  });

  it("reports a missing herdr CLI as the list error, not a failed call", async () => {
    registerMachineRpcs(server as never, { overviews: new MachineOverviews({ run: async () => { throw new Error("The herdr command was not found on the Paseo daemon's PATH"); } }),
      readMachineSettings: async () => ({ showRemote: true, excluded: [] }), adapter: remoteAdapter, chatCwd: () => "/h" });
    expect(await handlers.get("herdr.machines.overview")!({}, { paseo })).toMatchObject({ error: expect.stringContaining("not found"), machines: [] });
  });
});

describe("remote provider: Generic mode over herdr --machine", () => {
  const connections: ProviderConnection[] = [];
  afterEach(async () => { for (const connection of connections.splice(0)) await connection.close(); });
  const config: ProviderSessionConfig = { cwd: "/home/local", env: {}, mcpServers: {}, settings: {}, persist: true };
  const bind = (extra: Record<string, unknown>): ProviderSessionConfig => ({ ...config, providerOptions: { [HERDR_BIND_OPTION]: { terminalId: "term_remote1", paneId: "w1:p1", ...extra } } });

  async function rig(options: { status?: string } = {}) {
    let status = options.status ?? "idle";
    let seq = 3;
    const { run, calls } = fakeCli((args, machine) => {
      if (machine !== "m-fast") return { code: 2, stderr: `error: unknown machine '${machine}'` };
      const command = args.slice(0, 2).join(" ");
      if (command === "agent list") return ok("cli:agent:list", { type: "agent_list", agents: [agent({ agent_status: status, state_change_seq: seq, completion_seq: seq })] });
      if (command === "pane process-info") return ok("cli:pane:process_info", { type: "pane_process_info", process_info: { pane_id: "w1:p1", shell_pid: 5, foreground_process_group_id: 9, foreground_processes: [{ pid: 9, name: "claude", argv: ["claude"] }] } });
      if (command === "pane read") return { stdout: "❯ remote screen\n" };
      if (command === "agent prompt") { status = "working"; seq++; return ok("cli:agent:prompt", { type: "agent_prompted", agent: agent({ agent_status: "working" }) }); }
      if (command === "pane send-keys") return ok("cli:request", { type: "pane_keys_sent" });
      return fail("unexpected", args.join(" "));
    });
    const boundSessions = new BoundSessions();
    const provider = createHerdrProvider(remoteAdapter, async () => { throw new Error("the local socket must not be used"); }, {
      resolver: createResolver([remoteAdapter]), bindHistoryDelayMs: 20, boundSessions,
      machines: { request: (machine) => machineRequest(run, machine), status: async () => ({ available: true }), pollIntervalMs: 50 },
    });
    const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
    const failure = async (requestId: string) => {
      await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed" && event.requestId === requestId)).toBe(true));
      const event = events.find((candidate) => candidate.type === "request.failed" && candidate.requestId === requestId);
      return event && event.type === "request.failed" ? event.error.message : "";
    };
    return { provider, connection, events, calls, failure, boundSessions, setStatus: (next: string) => { status = next; seq++; } };
  }

  it("binds a remote agent, shows its terminal text, and reads only through herdr --machine", async () => {
    const { connection, events, calls, boundSessions } = await rig();
    await connection.send({ type: "session.open", requestId: "open", sessionId: "s1", config: bind({ machine: "m-fast" }), history: "skip" });
    await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "open")).toBe(true));
    const opened = events.find((event) => event.type === "session.opened");
    if (!opened || opened.type !== "session.opened") throw new Error("not opened");
    expect(parseBinding(opened.persistence!, remoteAdapter)).toMatchObject({ machine: "m-fast", terminalId: "term_remote1", harness: "remote", herdrSession: null });
    expect(boundSessions.flushHistory(null, "term_remote1", "m-fast")).toBe(1);
    await vi.waitFor(() => expect(events.some((event) => event.type === "timeline.item" && "text" in event.item && event.item.text.includes("remote screen"))).toBe(true));
    expect(events.find((event) => event.type === "session.notice")).toMatchObject({ notice: { id: "attach", description: expect.stringContaining("another machine") } });
    expect(calls.every((call) => call.args[0] === "--machine" && call.args[1] === "m-fast")).toBe(true);
    expect(calls.some((call) => call.args[2] === "agent" && call.args[3] === "prompt")).toBe(false);
  });

  it("delivers a prompt with herdr --machine agent prompt and stops with Esc", async () => {
    const { connection, events, calls } = await rig();
    await connection.send({ type: "session.open", requestId: "open", sessionId: "s1", config: bind({ machine: "m-fast" }), history: "skip" });
    await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
    await connection.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: "c1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "status please" }] } } });
    await vi.waitFor(() => expect(events.some((event) => event.type === "session.prompt_result" && event.clientMessageId === "c1")).toBe(true));
    const result = events.find((event) => event.type === "session.prompt_result");
    expect(result).toMatchObject({ result: { type: "turn" } });
    expect(calls.find((call) => call.args[2] === "agent" && call.args[3] === "prompt")!.args).toEqual(["--machine", "m-fast", "agent", "prompt", "w1:p1", "status please"]);
    await connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    await vi.waitFor(() => expect(calls.some((call) => call.args[2] === "pane" && call.args[3] === "send-keys")).toBe(true));
    expect(calls.find((call) => call.args[3] === "send-keys")!.args).toEqual(["--machine", "m-fast", "pane", "send-keys", "w1:p1", "esc"]);
  });

  it("reopens a saved remote chat on its own machine", async () => {
    const { connection, events, calls } = await rig();
    const persistence = persistenceOf({ harness: "remote", herdrSession: null, machine: "m-fast", terminalId: "term_remote1", agentName: null, sessionRef: null, cwd: "/home/remote/project", submittedMessages: {} });
    await connection.send({ type: "session.open", requestId: "reopen", sessionId: "s2", config, history: "skip", persistence });
    await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "reopen")).toBe(true));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.args[1] === "m-fast")).toBe(true);
  });

  it("refuses a binding without a machine, a shell binding, a create, and lists nothing for import", async () => {
    const { connection, events, failure, calls } = await rig();
    await connection.send({ type: "session.open", requestId: "local", sessionId: "a", config: bind({}), history: "skip" });
    expect(await failure("local")).toMatch(/agents on other Herdr machines/);
    await connection.send({ type: "session.open", requestId: "shell", sessionId: "b", config: bind({ machine: "m-fast", allowShell: true }), history: "skip" });
    expect(await failure("shell")).toMatch(/cannot take shell input/);
    await connection.send({ type: "session.open", requestId: "create", sessionId: "c", config, history: "skip" });
    expect(await failure("create")).toMatch(/can't be started from Paseo/);
    await connection.send({ type: "sessions", requestId: "list", cwd: "/" });
    await vi.waitFor(() => expect(events.some((event) => event.type === "sessions")).toBe(true));
    expect(events.find((event) => event.type === "sessions")).toMatchObject({ sessions: [] });
    expect(calls).toEqual([]);
  });

  it("keeps a local provider from taking a remote binding", async () => {
    const provider = createHerdrProvider(genericAdapter, async () => "/nonexistent/herdr.sock", { bindHistoryDelayMs: 20 });
    const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({ type: "session.open", requestId: "r", sessionId: "x", config: bind({ machine: "m-fast" }), history: "skip" });
    await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed")).toBe(true));
    expect(events.find((event) => event.type === "request.failed")).toMatchObject({ error: { message: expect.stringMatching(/runs on another Herdr machine/) } });
  });
});

describe("bindHerdrChat for a remote pane", () => {
  it("files the chat under the local folder, names the machine and passes it to the bind option and ready", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-r" }));
    const openProject = vi.fn(async () => ({ workspace: { id: "home-workspace", workspaceDirectory: "/home/local" } }));
    const ready = vi.fn(async () => ({ flushed: 1 }));
    const paseo = createPaseoApi({ openProject, createAgent } as never);
    try {
      const row = { terminalId: "term_remote1", paneId: "w1:p1", provider: "herdr-remote", cwd: "/home/remote/project", machine: "m-fast", machineLabel: "fast", chatCwd: "/home/local" };
      expect(await bindHerdrChat(paseo, ready, row, "Remote work")).toBe("chat-r");
      expect(JSON.stringify(openProject.mock.calls)).toContain("/home/local");
      expect(JSON.stringify(openProject.mock.calls)).not.toContain("/home/remote/project");
      expect(createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        config: expect.objectContaining({ provider: "herdr-remote", title: "Remote work · fast",
          providerOptions: { herdrBind: { terminalId: "term_remote1", paneId: "w1:p1", machine: "m-fast" } } }),
      }));
      expect(ready).toHaveBeenCalledExactlyOnceWith({ terminalId: "term_remote1", machine: "m-fast" });
      await expect(bindHerdrChat(paseo, ready, { ...row, chatCwd: null }, "x")).rejects.toThrow(/can't be opened/);
    } finally { await paseo.dispose(); }
  });
});

describe("client helpers for machines", () => {
  it("describes each machine state", () => {
    const now = "2026-12-06T10:01:00.000Z";
    expect(machineStatusText({ status: "online", error: null, updatedAt: now, version: "0.9.4" }, now)).toEqual({ text: "Online, Herdr 0.9.4", tone: "muted" });
    expect(machineStatusText({ status: "slow", error: null, updatedAt: "2026-12-06T10:00:30.000Z", version: null }, now)).toEqual({ text: "Slow to answer; showing the list from 30 s ago", tone: "warning" });
    expect(machineStatusText({ status: "offline", error: "timed out", updatedAt: "2026-12-06T09:56:00.000Z", version: null }, now)).toEqual({ text: "Offline: timed out. Showing the last list, from 5 min ago.", tone: "danger" });
    expect(machineStatusText({ status: "offline", error: "no route", updatedAt: null, version: null }, now)).toEqual({ text: "Offline: no route", tone: "danger" });
    expect(machineStatusText({ status: "checking", error: null, updatedAt: null, version: null }, now).text).toBe("Checking…");
    expect(ageText("2026-12-06T07:00:00.000Z", now)).toBe("3 h ago");
    expect(machineStatusText({ status: "online", error: null, updatedAt: now, version: "0.9.1" }, now)).toEqual({ text: "Online, Herdr 0.9.1 (chats need 0.9.3 or newer there)", tone: "warning" });
  });

  it("moves a machine in and out of the exclusion list", () => {
    expect(toggleExcluded([], "a", false)).toEqual(["a"]);
    expect(toggleExcluded(["a", "b"], "a", true)).toEqual(["b"]);
    expect(toggleExcluded(["a"], "a", false)).toEqual(["a"]);
    expect(remoteChatTitle("Remote work", "sqianxps")).toBe("Remote work · sqianxps");
  });
});

describe("review regressions", () => {
  const processInfo = (pid: number) => ok("cli:pane:process_info", { type: "pane_process_info", process_info: { pane_id: "w1:p1", shell_pid: 5, foreground_process_group_id: pid, foreground_processes: [{ pid, name: "claude", argv: ["claude"] }] } });
  const boundChat = (pid: number): HerdrChat => ({ agentId: "chat-old", herdrSession: null, terminalId: "term_remote1", harness: "Remote", harnessId: "remote", sessionRef: null,
    title: null, cwd: "/home/local", lastActivityAt: "2026-12-06T10:00:00.000Z", machine: "m-fast", occupant: { pid, tty: null } });

  it("does not link a chat whose agent was restarted in the same terminal (new pid), so the row offers a fresh chat", async () => {
    let pid = 9;
    const { run } = fakeCli((args) => (args[0] === "pane" ? processInfo(pid) : fail("unexpected", args.join(" "))));
    const snap = parseSnapshot(snapshot());
    const request = machineRequest(run, "m-fast");
    const linked = async () => machineWorkspaces(machines[0]!, snap, [boundChat(9)], remoteAdapter,
      { chatCwd: "/h", processes: await machineProcesses(snap, "m-fast", [boundChat(9)], remoteAdapter, request) })[0]!.tabs[0]!.agents[0]!;
    expect((await linked()).paseoAgentId).toBe("chat-old");
    pid = 10;
    const row = await linked();
    expect(row.paseoAgentId).toBeNull();
    expect(rowActions(row, { shellInput: false, canNavigate: true }).openAgent).toBe("bind");
  });

  it("checks the occupant through herdr.machines.overview with Paseo's real chat list", async () => {
    const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
    const server = { handle: (rpc: { name: string }, handler: (input: unknown, context: unknown) => Promise<unknown>) => { handlers.set(rpc.name, handler); } };
    const binding = { harness: "remote", herdrSession: null, machine: "m-fast", terminalId: "term_remote1", agentName: null, sessionRef: null, cwd: "/home/remote/project", submittedMessages: {},
      occupant: { pid: 9, tty: null, instanceId: "9@remote:x" } };
    const paseo = { agents: { list: async () => ({ pageInfo: { hasMore: false }, entries: [{ agent: { id: "chat-old", provider: "herdr-remote", archivedAt: null, title: null, cwd: "/h",
      updatedAt: "2026-12-06T10:00:00.000Z", lastUserMessageAt: null, persistence: { sessionId: "x", metadata: { pluginProviderPersistence: persistenceOf(binding) } } } }] }) } };
    const { run } = fakeCli((args, machine) => (args[0] === "machine" ? { stdout: JSON.stringify(machines) } : args[0] === "api" ? ok("s", snapshot()) : machine ? processInfo(10) : fail("x", "y")));
    registerMachineRpcs(server as never, { overviews: new MachineOverviews({ run, deadlineMs: 200 }), readMachineSettings: async () => ({ showRemote: true, excluded: ["m-slow"] }),
      adapter: remoteAdapter, chatCwd: () => "/h", request: (id) => machineRequest(run, id) });
    const answer = herdrMachinesOverviewRpc.output.parse(await handlers.get("herdr.machines.overview")!({}, { paseo }));
    expect(answer.machines[0]!.workspaces[0]!.tabs[0]!.agents[0]!.paseoAgentId).toBeNull();
  });

  it("offers Open agent for a remote agent that reports no working directory", () => {
    const snap = parseSnapshot(snapshot([agent({ cwd: null, foreground_cwd: null })]));
    const row = machineWorkspaces(machines[0]!, snap, [], remoteAdapter, { chatCwd: "/home/local" })[0]!.tabs[0]!.agents[0]!;
    expect(row).toMatchObject({ cwd: null, chatCwd: "/home/local", provider: "herdr-remote" });
    expect(rowActions(row, { shellInput: false, canNavigate: true }).openAgent).toBe("bind");
    // A local row without a folder still has no Open agent.
    expect(rowActions({ ...row, machine: null, chatCwd: null }, { shellInput: false, canNavigate: true }).openAgent).toBeNull();
  });

  it("refuses forwarded calls to a machine that is switched off, before running anything", async () => {
    const { run, calls } = fakeCli(() => ok("cli:agent:list", { type: "agent_list", agents: [] }));
    let settings = { showRemote: true, excluded: [] as string[] };
    const request = gatedMachineRequest(machineRequest(run, "m-fast"), async () => machineAllowed(settings, "m-fast"), async () => "fast");
    await request("agent.list");
    settings = { showRemote: true, excluded: ["m-fast"] };
    await expect(request("agent.list")).rejects.toMatchObject({ code: "machine_switched_off", message: expect.stringContaining("Machine fast is switched off") });
    settings = { showRemote: false, excluded: [] };
    await expect(request("pane.read", { pane_id: "w1:p1" })).rejects.toMatchObject({ code: "machine_switched_off" });
    expect(calls).toHaveLength(1);
  });

  it("stops an open remote chat from contacting its machine once other machines are turned off", async () => {
    const { run, calls } = fakeCli((args) => {
      const command = args.slice(0, 2).join(" ");
      if (command === "agent list") return ok("cli:agent:list", { type: "agent_list", agents: [agent()] });
      if (command === "pane process-info") return processInfo(9);
      if (command === "pane read") return { stdout: "screen\n" };
      return fail("unexpected", args.join(" "));
    });
    let settings = { showRemote: true, excluded: [] as string[] };
    const provider = createHerdrProvider(remoteAdapter, async () => { throw new Error("no local socket"); }, {
      resolver: createResolver([remoteAdapter]), bindHistoryDelayMs: 20,
      machines: { request: (id) => gatedMachineRequest(machineRequest(run, id), async () => machineAllowed(settings, id), async () => id), status: async () => ({ available: true }), pollIntervalMs: 50 },
    });
    const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "session.open", requestId: "open", sessionId: "s", history: "skip",
        config: { cwd: "/h", env: {}, mcpServers: {}, settings: {}, persist: true, providerOptions: { [HERDR_BIND_OPTION]: { terminalId: "term_remote1", paneId: "w1:p1", machine: "m-fast" } } } });
      await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
      await vi.waitFor(() => expect(calls.length).toBeGreaterThan(6));
      settings = { showRemote: false, excluded: [] };
      await new Promise((resolve) => setTimeout(resolve, 120));
      const after = calls.length;
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(calls.length).toBe(after);
      // A prompt is refused without contacting the machine.
      await connection.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: "c", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hi" }] } } });
      await vi.waitFor(() => expect(events.some((event) => event.type === "session.prompt_result")).toBe(true));
      expect(events.find((event) => event.type === "session.prompt_result")).toMatchObject({ result: { type: "failed" } });
      expect(calls.length).toBe(after);
      // Switched on again, the chat reads its machine again.
      settings = { showRemote: true, excluded: [] };
      await vi.waitFor(() => expect(calls.length).toBeGreaterThan(after));
    } finally { await connection.close(); }
  });
});
