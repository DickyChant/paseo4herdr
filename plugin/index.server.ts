import type { PluginServerContext } from "@getpaseo/plugin/server";
import { harnesses } from "./server/harness/registry.js";
import { createResolver } from "./server/harness/resolve.js";
import { piAdapter } from "./server/harness/pi/adapter.js";
import { createHerdrProvider } from "./server/provider.js";
import { registerManagementRpcs } from "./server/rpc.js";
import { piCompanionInstallStatus } from "./server/harness/pi/companion-install.js";
import { BoundSessions, OpenSessions } from "./server/bound-sessions.js";
import { TargetReadiness, defaultTargetReadinessDeps, resolveTarget } from "./server/herdr/target.js";
import { PaseoHost } from "./server/host.js";
import { herdrDensitySettings, herdrMachineSettings, herdrNoticeSettings, herdrSettings, herdrViewSettings } from "./shared/settings.js";
import { homedir } from "node:os";
import { remoteAdapter } from "./server/harness/remote/adapter.js";
import { execHerdrRunner, gatedMachineRequest, listSavedMachines, machineAllowed, machineRequest } from "./server/herdr/machines.js";
import { MachineOverviews, registerMachineRpcs } from "./server/machine-overview.js";
import { findOnPath } from "./server/rpc.js";
import { createShellEpochCache } from "./server/shell-epoch-cache.js";
import { copyToMachine } from "./server/herdr/machine-files.js";
import { prepareHandoff, type HandoffItem } from "./server/handoff.js";
import { herdrHandoffRpc } from "./shared/handoff.js";

/** How often the plugin samples Herdr to stamp agent state changes. */
const STATE_POLL_MS = 5000;
/** How often an open chat with an agent on another machine polls it (each poll is three `herdr --machine` calls). */
const REMOTE_POLL_MS = 4000;

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(herdrSettings);
  server.registerSettings(herdrViewSettings);
  server.registerSettings(herdrDensitySettings);
  server.registerSettings(herdrNoticeSettings);
  const machineSettings = server.registerSettings(herdrMachineSettings);
  const env = process.env;
  // Adapter routing (F3): one resolver over every registered adapter, shared by providers and RPCs.
  const resolver = createResolver(harnesses);
  // `enablePi` keeps gating only the Pi adapter; per-adapter toggles wait for a settings wave.
  const harnessEnabled = (values: { enablePi: boolean }, adapterId: string): boolean =>
    adapterId === piAdapter.id ? values.enablePi : true;
  const readiness = new TargetReadiness({ ...defaultTargetReadinessDeps(), env: () => env });
  const readSettings = async () => {
    const state = await settings.read();
    if (state.status === "invalid") throw new Error(state.error);
    return state.values;
  };
  // The enable epoch of the shell gate: the settings UI stores a new one on every move of "Allow shell input". A setting
  // that is on with no epoch (written before epochs, or by something other than the UI switch) keeps the gate closed.
  // The cache is the synchronous view for the checks between the last foreground look and a write, where no I/O is allowed.
  const shellGate = createShellEpochCache(settings);
  const readTarget = async () => {
    const values = await readSettings();
    return { target: resolveTarget(values, env), piEnabled: values.enablePi, enabled: (adapterId: string) => harnessEnabled(values, adapterId) };
  };
  // Refreshed on every socketPath() call so the sync session hook sees the target that call resolved.
  let herdrSession: string | null = null;
  const socketPath = async () => {
    const { target } = await readTarget();
    herdrSession = target.herdrSession;
    // Only an auto-start target needs the readiness round trip; connect-only targets fail on first use.
    return target.autoStart ? (await readiness.ensureReady(target)).target.socketPath : target.socketPath;
  };
  const boundSessions = new BoundSessions();
  const openSessions = new OpenSessions();
  // Paseo gives every hook the plugin's one PaseoApi, which stays valid until the plugin stops. Provider code has no
  // other way to reach it, so capture it from the first hook that fires. Our own cards fire permission_requested.
  const host = new PaseoHost();
  for (const name of ["agent.permission_requested", "agent.turn_started", "agent.created"] as const) {
    server.on(name, (_event, context) => { host.capture(context.paseo); });
  }
  for (const adapter of harnesses) {
    server.registerProvider(createHerdrProvider(adapter, socketPath, {
      getHerdrSession: () => herdrSession,
      isEnabled: async () => harnessEnabled(await readSettings(), adapter.id),
      shellEpoch: shellGate.read,
      shellEpochNow: shellGate.now,
      resolver,
      boundSessions,
      openSessions,
      getPaseo: () => host.get(),
    }));
  }
  // Other machines (seam 4): Herdr's saved SSH machines, reached only through `herdr --machine <id>`.
  let herdrPath: Promise<string | null> | null = null;
  const findHerdr = () => (herdrPath ??= findOnPath("herdr", env).then((found) => { if (!found) herdrPath = null; return found; }));
  const runHerdr = execHerdrRunner(findHerdr);
  const overviews = new MachineOverviews({ run: runHerdr });
  const readMachineSettings = async () => {
    const state = await machineSettings.read();
    if (state.status === "invalid") throw new Error(state.error);
    return state.values;
  };
  // Read before every forwarded call, so switching a machine off stops open chats from contacting it too. A setting that
  // can't be read counts as the default (every machine on), the same as for the list.
  const machineOn = (machineId: string) => async () =>
    machineAllowed(await readMachineSettings().catch(() => ({ showRemote: true, excluded: [] as string[] })), machineId);
  const machineLabel = (machineId: string) => async () =>
    (await overviews.savedMachines().catch(() => [])).find((machine) => machine.id === machineId)?.label ?? machineId;
  const remoteRequest = (machineId: string) => gatedMachineRequest(machineRequest(runHerdr, machineId), machineOn(machineId), machineLabel(machineId));
  server.registerProvider(createHerdrProvider(remoteAdapter, socketPath, {
    resolver: createResolver([remoteAdapter]),
    boundSessions,
    openSessions,
    getPaseo: () => host.get(),
    machines: {
      request: remoteRequest,
      status: async () => {
        const machines = await listSavedMachines(runHerdr);
        return machines.some((machine) => machine.enabled)
          ? { available: true as const }
          : { available: false as const, diagnostic: "Herdr has no enabled saved machines (herdr machine list)" };
      },
      pollIntervalMs: REMOTE_POLL_MS,
      // Pictures and files from a message go over the machine's own SSH target; Herdr has no file transfer.
      copyFile: (machineId) => async (localPath, name) => {
        if (!(await machineOn(machineId)())) throw new Error("this machine is switched off in the Herdr plugin settings");
        const machine = (await listSavedMachines(runHerdr)).find((entry) => entry.id === machineId);
        if (!machine) throw new Error("Herdr no longer lists this machine");
        return copyToMachine(machine.target || machine.label, localPath, name);
      },
    },
  }));
  registerMachineRpcs(server, {
    overviews,
    readMachineSettings,
    request: remoteRequest,
    adapter: remoteAdapter,
    chatCwd: () => homedir(),
  });
  const stopRpcs = registerManagementRpcs(server, { statePollMs: STATE_POLL_MS, readTarget, shellEpoch: shellGate.read, ensureReady: (target) => readiness.ensureReady(target), harnesses, boundSessions, openSessions, resolver, companionStatus: () => piCompanionInstallStatus() });
  // "Continue in Codex / Claude Code": write the chat's conversation to a file the new agent reads first.
  server.handle(herdrHandoffRpc, (input, { paseo }) => prepareHandoff(input, {
    agent: async (agentId) => {
      const found = (await paseo.agents.ref(agentId).refresh())?.agent;
      return found ? { provider: found.provider, cwd: found.cwd, title: found.title } : null;
    },
    items: async (agentId) => {
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 500, projection: "projected" });
      return page.entries.map((entry) => entry.item as HandoffItem);
    },
  }));
  return () => { shellGate.stop(); stopRpcs(); };
}
