import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { herdrMachinesListRpc, herdrMachinesOverviewRpc, type MachineStatus, type OverviewAgent, type OverviewMachine, type OverviewTab, type OverviewWorkspace } from "../shared/rpc.js";
import { AgentInfoSchema, PaneInfoSchema, WorkspaceListResultSchema, TabListResultSchema, type AgentInfo } from "./herdr/schema.js";
import { listSavedMachines, REMOTE_READ_TIMEOUT_MS, SnapshotSchema, type HerdrCliRunner, type SavedMachine } from "./herdr/machines.js";
import type { HarnessAdapter } from "./harness/types.js";
import { createResolver } from "./harness/resolve.js";
import { chatKey as terminalKey, FACTS_DEADLINE_MS, herdrChats, paneProcesses, reconcileChats, withDeadline, type HerdrChat, type PaneProcesses } from "./rpc.js";
import type { HerdrRequestFn } from "./harness/types.js";

type PaseoApi = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];

/** One machine's last snapshot, parsed into the pieces the overview needs. */
export interface MachineSnapshot {
  version: string | null;
  workspaces: z.infer<typeof WorkspaceListResultSchema>["workspaces"];
  tabs: z.infer<typeof TabListResultSchema>["tabs"];
  panes: z.infer<typeof PaneInfoSchema>[];
  agents: AgentInfo[];
}

/** Each entry is parsed on its own: one odd pane must not hide a whole machine. */
function parseEach<T>(schema: z.ZodType<T>, items: readonly unknown[]): T[] {
  return items.flatMap((item) => { const parsed = schema.safeParse(item); return parsed.success ? [parsed.data] : []; });
}

export function parseSnapshot(result: unknown): MachineSnapshot {
  const { snapshot } = SnapshotSchema.parse(result);
  return {
    version: snapshot.version ?? null,
    workspaces: parseEach(WorkspaceListResultSchema.shape.workspaces.element, snapshot.workspaces),
    tabs: parseEach(TabListResultSchema.shape.tabs.element, snapshot.tabs),
    panes: parseEach(PaneInfoSchema, snapshot.panes),
    agents: parseEach(AgentInfoSchema, snapshot.agents),
  };
}

export interface MachineOverviewOptions {
  run: HerdrCliRunner;
  now?: () => number;
  /** A machine is re-read at most this often (ms). */
  minRefreshMs?: number;
  /** After a failed read, wait this long before contacting the machine again (ms). */
  offlineRetryMs?: number;
  /** How long one overview answer waits for refreshes before returning what it has (ms). */
  deadlineMs?: number;
  /** Timeout of one `api snapshot` (ms). */
  readTimeoutMs?: number;
  /** How long the saved-machine list is reused (ms); it is local, but it is read on every answer otherwise. */
  listTtlMs?: number;
}

interface Entry {
  machine: SavedMachine;
  last: { at: number; snapshot: MachineSnapshot } | null;
  error: string | null;
  attemptAt: number;
  inFlight: Promise<void> | null;
  inFlightSince: number;
}

export interface MachineState {
  machine: SavedMachine;
  status: MachineStatus;
  error: string | null;
  updatedAt: number | null;
  snapshot: MachineSnapshot | null;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/**
 * Last known state per saved machine. Each answer starts a refresh for every included machine that is due (one
 * `herdr --machine <id> api snapshot`), waits at most `deadlineMs` for them together, and returns the cached state of each:
 * a machine that is slower than the deadline shows its previous snapshot as `slow`, one that failed shows it as `offline`.
 * A refresh keeps running after the answer and fills the cache for the next one. Read-only: nothing here writes to a machine.
 */
export class MachineOverviews {
  private readonly entries = new Map<string, Entry>();
  private list: { at: number; machines: SavedMachine[] } | null = null;
  private readonly now: () => number;
  private readonly minRefreshMs: number;
  private readonly offlineRetryMs: number;
  private readonly deadlineMs: number;
  private readonly readTimeoutMs: number;
  private readonly listTtlMs: number;

  constructor(private readonly options: MachineOverviewOptions) {
    this.now = options.now ?? Date.now;
    this.minRefreshMs = options.minRefreshMs ?? 3000;
    this.offlineRetryMs = options.offlineRetryMs ?? 20_000;
    this.deadlineMs = options.deadlineMs ?? 2500;
    this.readTimeoutMs = options.readTimeoutMs ?? REMOTE_READ_TIMEOUT_MS;
    this.listTtlMs = options.listTtlMs ?? 10_000;
  }

  /** Herdr's saved machines (cached briefly). Throws when the CLI can't list them. */
  async savedMachines(fresh = false): Promise<SavedMachine[]> {
    if (!fresh && this.list && this.now() - this.list.at < this.listTtlMs) return this.list.machines;
    const machines = await listSavedMachines(this.options.run);
    this.list = { at: this.now(), machines };
    return machines;
  }

  private entry(machine: SavedMachine): Entry {
    let entry = this.entries.get(machine.id);
    if (!entry) {
      entry = { machine, last: null, error: null, attemptAt: Number.NEGATIVE_INFINITY, inFlight: null, inFlightSince: 0 };
      this.entries.set(machine.id, entry);
    }
    entry.machine = machine;
    return entry;
  }

  private refresh(entry: Entry): void {
    if (entry.inFlight) return;
    const wait = entry.error ? this.offlineRetryMs : this.minRefreshMs;
    if (this.now() - entry.attemptAt < wait) return;
    entry.attemptAt = this.now();
    entry.inFlightSince = entry.attemptAt;
    entry.inFlight = (async () => {
      try {
        const result = await this.options.run(["--machine", entry.machine.id, "api", "snapshot"], { timeoutMs: this.readTimeoutMs });
        if (result.code !== 0) throw new Error(cliFailure(result.stderr, result.stdout, result.code));
        let parsed: { result?: unknown; error?: { message?: string } };
        try { parsed = JSON.parse(result.stdout.trim()); } catch { throw new Error("herdr api snapshot printed something that is not JSON"); }
        if (parsed.error) throw new Error(parsed.error.message ?? "herdr api snapshot failed");
        entry.last = { at: this.now(), snapshot: parseSnapshot(parsed.result) };
        entry.error = null;
      } catch (error) {
        entry.error = errorText(error);
      } finally {
        entry.inFlight = null;
      }
    })();
  }

  /** Refresh what is due, wait up to the deadline, then report every machine in `machines`' order. */
  async states(machines: readonly SavedMachine[]): Promise<MachineState[]> {
    const entries = machines.map((machine) => this.entry(machine));
    for (const entry of entries) this.refresh(entry);
    const pending = entries.flatMap((entry) => (entry.inFlight ? [entry.inFlight] : []));
    if (pending.length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled(pending), new Promise<void>((resolve) => { timer = setTimeout(resolve, this.deadlineMs); })]);
      clearTimeout(timer);
    }
    // Forget machines no longer saved, so their snapshots don't linger in memory.
    const ids = new Set(machines.map((machine) => machine.id));
    for (const id of this.entries.keys()) if (!ids.has(id) && !this.entries.get(id)?.inFlight) this.entries.delete(id);
    return entries.map((entry): MachineState => ({
      machine: entry.machine,
      // A retry of a failed machine stays offline until it answers; only a machine whose last read worked can be "slow".
      status: entry.error ? "offline" : entry.inFlight ? (entry.last ? "slow" : "checking") : entry.last ? "online" : "checking",
      error: entry.error,
      updatedAt: entry.last?.at ?? null,
      snapshot: entry.last?.snapshot ?? null,
    }));
  }
}

function cliFailure(stderr: string, stdout: string, code: number | null): string {
  for (const text of [stderr, stdout]) {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(trimmed) as { error?: { message?: unknown } };
        if (typeof parsed.error?.message === "string") return parsed.error.message;
      } catch { /* not JSON */ }
    }
  }
  const text = stderr.trim().split("\n").slice(0, 3).join(" ").slice(0, 300);
  return text || `herdr exited with status ${code}`;
}

/** Remote bindings carry no Herdr session name. */
const chatKey = (terminalId: string) => terminalKey(null, terminalId);

/** Every pane of a snapshot as an agent entry: the detected agents, then panes with no agent as plain entries. */
export function machineAgents(snapshot: MachineSnapshot): AgentInfo[] {
  const listed = new Set(snapshot.agents.map((agent) => agent.terminal_id));
  // Panes with no detected agent are listed as plain terminals (no chat: remote shells are never typed into).
  const plain = snapshot.panes.filter((pane) => !pane.agent && !listed.has(pane.terminal_id)).map((pane) => AgentInfoSchema.parse({
    terminal_id: pane.terminal_id, name: null, agent: null,
    title: pane.title ?? pane.label ?? null, terminal_title: pane.terminal_title ?? null, terminal_title_stripped: pane.terminal_title_stripped ?? null,
    agent_status: "unknown", workspace_id: pane.workspace_id, tab_id: pane.tab_id, pane_id: pane.pane_id, focused: pane.focused,
    cwd: pane.cwd ?? null, foreground_cwd: pane.foreground_cwd ?? null, revision: pane.revision ?? 0,
  }));
  return [...snapshot.agents, ...plain];
}

/** One machine's chats, by the binding's machine id. */
const chatsOn = (chats: readonly HerdrChat[], machineId: string): HerdrChat[] => chats.filter((chat) => chat.machine === machineId);

/**
 * The foreground process of each terminal on `machine` that has a remote chat with a recorded occupant (one forwarded
 * `pane.process_info` each, bounded by a deadline), so a chat whose agent was replaced in its terminal is not the row's
 * live chat. A pane that can't be read in time has no entry and keeps its chat, as on the local machine.
 */
export async function machineProcesses(snapshot: MachineSnapshot, machineId: string, chats: readonly HerdrChat[], adapter: HarnessAdapter, request: HerdrRequestFn): Promise<PaneProcesses> {
  const live = new Map(machineAgents(snapshot).map((agent) => [agent.terminal_id, agent]));
  const read = (method: string, params: Record<string, unknown>) => request(method, params);
  const processes = await withDeadline(paneProcesses(chatsOn(chats, machineId), live, LOCAL_LESS_TARGET, createResolver([adapter]), read), FACTS_DEADLINE_MS + 500);
  return processes ?? new Map();
}

/**
 * The overview rows for one machine's snapshot, grouped like the local overview (workspace, tab, pane). With `processes`,
 * a chat whose recorded occupant no longer holds its terminal is not linked (its agent was restarted or replaced).
 */
export function machineWorkspaces(
  machine: SavedMachine,
  snapshot: MachineSnapshot,
  chats: readonly HerdrChat[],
  adapter: HarnessAdapter,
  options: { chatCwd: string; processes?: PaneProcesses },
): OverviewWorkspace[] {
  const resolver = createResolver([adapter]);
  const agents = machineAgents(snapshot);
  const live = new Map(agents.map((agent) => [agent.terminal_id, agent]));
  const reconciled = reconcileChats(chatsOn(chats, machine.id), live, LOCAL_LESS_TARGET, resolver, options.processes);
  const paneLabel = new Map(snapshot.panes.map((pane) => [pane.pane_id, pane.label?.trim() || null]));
  const paneNumber = new Map<string, number>();
  const perTab = new Map<string, number>();
  for (const pane of snapshot.panes) {
    const position = (perTab.get(pane.tab_id) ?? 0) + 1;
    perTab.set(pane.tab_id, position);
    paneNumber.set(pane.pane_id, pane.number ?? position);
  }
  const attachCommand = `herdr --remote ${machine.target ?? machine.label}${machine.session && machine.session !== "default" ? ` --session ${machine.session}` : ""}`;
  const row = (agent: AgentInfo): OverviewAgent => {
    const isPlain = !agent.agent;
    const bound = reconciled.get(chatKey(agent.terminal_id));
    return {
      terminalId: agent.terminal_id,
      paneId: agent.pane_id,
      name: agent.name ?? null,
      title: agent.terminal_title_stripped ?? agent.title ?? agent.terminal_title ?? null,
      kind: agent.agent ?? null,
      harness: isPlain ? null : adapter.label,
      provider: isPlain ? null : `herdr-${adapter.id}`,
      status: isPlain ? "unknown" : agent.agent_status,
      cwd: agent.cwd ?? agent.foreground_cwd ?? null,
      paseoAgentId: bound?.owner.agentId ?? null,
      duplicateChatIds: [],
      attachCommand,
      // `herdr --machine` forwards no interactive attach, and `herdr --remote` can offer to start a server: no terminal button.
      attach: null,
      inputReady: null,
      canRestart: false,
      paneNumber: paneNumber.get(agent.pane_id) ?? null,
      paneLabel: paneLabel.get(agent.pane_id) ?? null,
      plain: isPlain,
      program: null,
      isShell: false,
      lastActivityAt: bound?.owner.lastActivityAt ?? null,
      lastActivitySource: bound ? "chat" : null,
      stateChangedAt: null,
      stateChangedExact: false,
      stateChangeSeq: agent.state_change_seq,
      sessionStartedAt: null,
      lastAssistantAt: null,
      model: null,
      cache: null,
      machine: machine.id,
      machineLabel: machine.label,
      chatCwd: options.chatCwd,
    };
  };
  const firstPaneCwd = (workspaceId: string) => {
    const tabNumber = new Map(snapshot.tabs.map((tab) => [tab.tab_id, tab.number]));
    const first = snapshot.panes.filter((pane) => pane.workspace_id === workspaceId).sort((a, b) => (tabNumber.get(a.tab_id) ?? 0) - (tabNumber.get(b.tab_id) ?? 0))[0];
    return first?.cwd ?? first?.foreground_cwd ?? null;
  };
  return [...snapshot.workspaces].sort((a, b) => a.number - b.number).map((workspace): OverviewWorkspace => ({
    // Ids are scoped to one Herdr server: prefix them so two machines' `w1` never collide in the client's lists.
    workspaceId: `${machine.id}/${workspace.workspace_id}`,
    number: workspace.number,
    label: workspace.label,
    focused: workspace.focused,
    cwd: firstPaneCwd(workspace.workspace_id),
    status: workspace.agent_status,
    tabs: snapshot.tabs.filter((tab) => tab.workspace_id === workspace.workspace_id).sort((a, b) => a.number - b.number).map((tab): OverviewTab => ({
      tabId: `${machine.id}/${tab.tab_id}`,
      number: tab.number,
      label: tab.label,
      focused: tab.focused,
      status: tab.agent_status,
      agents: agents.filter((agent) => agent.tab_id === tab.tab_id).map(row),
    })),
  }));
}

/** Remote chats are reconciled per machine with no Herdr session (a remote binding's `herdrSession` is null). */
const LOCAL_LESS_TARGET = { socketPath: "", herdrSession: null, source: "default", autoStart: false, autoStartDisabledReason: null } as const;

export interface MachineRpcDeps {
  overviews: MachineOverviews;
  /** The `herdr-machines` setting; a read failure shows every saved machine. */
  readMachineSettings(): Promise<{ showRemote: boolean; excluded: readonly string[] }>;
  /** The remote adapter (provider `herdr-remote`), for reconciling its chats. */
  adapter: HarnessAdapter;
  /** The forwarded request for one machine, for the occupant check of its chats; absent = no check. */
  request?(machineId: string): HerdrRequestFn;
  /** Local folder new remote chats are filed under (the daemon user's home). */
  chatCwd(): string;
  now?: () => number;
}

/** Saved machines the screen lists: Herdr's enabled ones, minus the user's exclusions. */
export function includedMachines(machines: readonly SavedMachine[], excluded: readonly string[]): SavedMachine[] {
  const skip = new Set(excluded);
  return machines.filter((machine) => machine.enabled && !skip.has(machine.id));
}

export function registerMachineRpcs(server: Pick<PluginServerContext, "handle">, deps: MachineRpcDeps): void {
  const now = deps.now ?? Date.now;
  server.handle(herdrMachinesListRpc, async () => {
    try {
      const machines = await deps.overviews.savedMachines(true);
      return { error: null, machines: machines.map((machine) => ({ id: machine.id, label: machine.label, target: machine.target ?? null, enabled: machine.enabled })) };
    } catch (error) {
      return { error: errorText(error), machines: [] };
    }
  });

  server.handle(herdrMachinesOverviewRpc, async (_input, { paseo }) => {
    const settings = await deps.readMachineSettings().catch(() => ({ showRemote: true, excluded: [] as readonly string[] }));
    const serverNow = () => new Date(now()).toISOString();
    if (!settings.showRemote) return { showRemote: false, error: null, machines: [], serverNow: serverNow(), chatError: null };
    let saved: SavedMachine[];
    try { saved = await deps.overviews.savedMachines(); }
    catch (error) { return { showRemote: true, error: errorText(error), machines: [], serverNow: serverNow(), chatError: null }; }
    const included = includedMachines(saved, settings.excluded);
    const [states, chatResult] = await Promise.all([
      deps.overviews.states(included),
      herdrChats(paseo as PaseoApi, [deps.adapter]).then((chats) => ({ chats, error: null }), (error: unknown) => ({ chats: [] as HerdrChat[], error: errorText(error) })),
    ]);
    // Occupant checks only for machines that just answered: an offline or slow one is not contacted again here.
    const processes = new Map(await Promise.all(states.map(async (state): Promise<[string, PaneProcesses | undefined]> =>
      [state.machine.id, state.status === "online" && state.snapshot && deps.request
        ? await machineProcesses(state.snapshot, state.machine.id, chatResult.chats, deps.adapter, deps.request(state.machine.id)).catch(() => undefined)
        : undefined])));
    const machines = states.map((state): OverviewMachine => ({
      id: state.machine.id,
      label: state.machine.label,
      target: state.machine.target ?? null,
      status: state.status,
      error: state.error,
      updatedAt: state.updatedAt === null ? null : new Date(state.updatedAt).toISOString(),
      version: state.snapshot?.version ?? null,
      workspaces: state.snapshot ? machineWorkspaces(state.machine, state.snapshot, chatResult.chats, deps.adapter, { chatCwd: deps.chatCwd(), ...(processes.get(state.machine.id) ? { processes: processes.get(state.machine.id)! } : {}) }) : [],
    }));
    return { showRemote: true, error: null, machines, serverNow: serverNow(), chatError: chatResult.error };
  });
}
