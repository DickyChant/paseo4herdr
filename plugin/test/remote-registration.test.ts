import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { afterEach, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { HERDR_BIND_OPTION } from "../shared/model.js";

/**
 * The machine setting through the plugin's real registration: a fake `herdr` on PATH logs every call, and the
 * `herdr-machines` setting is changed while a remote chat is open. Switched off, the machine is not contacted any more,
 * by the list or by the open chat.
 */
let directory: string | undefined;
const savedPath = process.env.PATH;
afterEach(async () => {
  process.env.PATH = savedPath;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

const AGENT = { agent: "claude", agent_status: "idle", completion_seq: 3, cwd: "/home/remote/project", focused: false, pane_id: "w1:p1", revision: 1,
  state_change_seq: 3, tab_id: "w1:t1", terminal_id: "term_remote1", workspace_id: "w1" };

async function fakeHerdr(): Promise<{ log: string; calls: () => Promise<string[]> }> {
  directory = await mkdtemp(join(tmpdir(), "fake-herdr-"));
  const log = join(directory, "calls.log");
  const reply = (result: unknown) => JSON.stringify({ id: "cli", result });
  const script = `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  "machine list --json") echo '${JSON.stringify([{ id: "m-fast", label: "fast", target: "fast", session: "default", enabled: true }])}' ;;
  *"agent list") echo '${reply({ type: "agent_list", agents: [AGENT] })}' ;;
  *"pane process-info"*) echo '${reply({ type: "pane_process_info", process_info: { pane_id: "w1:p1", foreground_process_group_id: 9, foreground_processes: [{ pid: 9, name: "claude" }] } })}' ;;
  *"pane read"*) echo "screen" ;;
  *"api snapshot") echo '${reply({ type: "session_snapshot", snapshot: { version: "0.9.4", workspaces: [], tabs: [], panes: [], agents: [AGENT] } })}' ;;
  *) echo '{"error":{"code":"unexpected","message":"unexpected"}}' >&2; exit 1 ;;
esac
`;
  await writeFile(join(directory, "herdr"), script);
  await chmod(join(directory, "herdr"), 0o755);
  process.env.PATH = `${directory}:${savedPath}`;
  return { log, calls: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean) };
}

it("stops contacting a machine, open chats included, once it is switched off", async () => {
  const { calls } = await fakeHerdr();
  let machineValues = { showRemote: true, excluded: [] as string[] };
  const providers: ProviderRegistration[] = [];
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const stop = contribute({
    registerProvider: (provider: ProviderRegistration) => providers.push(provider),
    registerSettings: (definition: { id: string; schema: { parse(value: unknown): unknown } }) => ({
      subscribe: () => () => {},
      read: async () => ({ status: "ready", revision: "r", values: definition.id === "herdr-machines" ? machineValues : definition.schema.parse({}) }),
    }),
    handle: (rpc: { name: string }, handler: (input: unknown, context: unknown) => Promise<unknown>) => { handlers.set(rpc.name, handler); },
    on: vi.fn(),
  } as unknown as PluginServerContext);
  const remote = providers.find((provider) => provider.id === "herdr-remote")!;
  const connection = await remote.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } };
  try {
    await connection.send({ type: "session.open", requestId: "open", sessionId: "s", history: "skip",
      config: { cwd: "/h", env: {}, mcpServers: {}, settings: {}, persist: true, providerOptions: { [HERDR_BIND_OPTION]: { terminalId: "term_remote1", paneId: "w1:p1", machine: "m-fast" } } } });
    await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true), { timeout: 10_000 });
    expect((await calls()).some((line) => line === "--machine m-fast pane read w1:p1 --source visible")).toBe(true);
    machineValues = { showRemote: false, excluded: [] };
    expect(await handlers.get("herdr.machines.overview")!({}, { paseo })).toMatchObject({ showRemote: false, machines: [] });
    // Let a call that was already running finish, then watch more than one poll period (4 s).
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const before = (await calls()).length;
    await new Promise((resolve) => setTimeout(resolve, 4500));
    expect((await calls()).slice(before).filter((line) => line.startsWith("--machine"))).toEqual([]);
    machineValues = { showRemote: true, excluded: ["m-fast"] };
    await new Promise((resolve) => setTimeout(resolve, 4500));
    expect((await calls()).slice(before).filter((line) => line.startsWith("--machine"))).toEqual([]);
  } finally {
    await connection.close();
    stop?.();
  }
}, 30_000);
