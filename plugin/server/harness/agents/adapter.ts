import type { HarnessAdapter, LaunchSpec, PromptDelivery, TranscriptLocator, TranscriptReader } from "../types.js";
import { resolveClaudeApproval, snapshotClaudeApprovals } from "./claude-approvals.js";
import { claudeConfig, claudeLaunchArgs, configureClaude, readClaudeConfig } from "./claude-settings.js";
import { codexConfig, codexLaunchArgs, configureCodex, readCodexConfig } from "./codex-settings.js";
import { isAgentOccupant, submitHerdrPrompt } from "../generic/adapter.js";
import { processInstanceId } from "../process-identity.js";
import { mapClaudeRecord } from "./claude.js";
import { mapCodexRecord } from "./codex.js";
import { mapCursorRecord } from "./cursor.js";
import { mapDshRecord } from "./dsh.js";
import { defaultLocateDeps, locateClaude, locateCodex, locateCursor, locateDsh } from "./locate.js";
import { expectPrompt } from "./prompts.js";
import { AgentTranscriptReader, type TranscriptAgentSpec } from "./reader.js";

/**
 * Transcript-backed agents: Claude Code, Codex, Cursor CLI and DSH running in Herdr panes. They work like the generic
 * adapter (bound to the pane, prompts through Herdr's `agent.prompt`, Stop as a key, turns ended by Herdr's status,
 * approvals answered in the terminal), but the timeline comes from the agent's own session file instead of screen
 * samples: user and assistant messages, reasoning, and tool calls with their results. No companion is installed.
 */
export interface TranscriptAgentOptions extends TranscriptAgentSpec {
  readonly nativeKinds: readonly string[];
  readonly interruptKeys: readonly string[];
  /**
   * Keys sent just before each prompt to empty the agent's input line. Claude Code and Cursor put a stopped prompt back
   * into their input box, and Herdr's `agent.prompt` types after whatever is there, so without this the next prompt
   * would be joined to the stopped one (verified live). Empty: nothing is sent.
   */
  readonly clearInputKeys: readonly string[];
  readonly blockedHint: string;
  /** Model, thinking and mode controls, and starting a new agent with them; absent = import and bind only. */
  readonly settings?: Pick<HarnessAdapter, "readConfig" | "configure" | "catalog"> & { launch: LaunchSpec };
  /** Answering the agent's permission and question dialogs from Paseo. */
  readonly approvals?: Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval">;
}

/** Ctrl+U empties one line of these agents' input; a stopped multi-line prompt needs one per line. */
const CLEAR_LINES = Array.from({ length: 16 }, () => "ctrl+u");

export function createTranscriptAgentAdapter(options: TranscriptAgentOptions): HarnessAdapter {
  const spec: TranscriptAgentSpec = options;
  return {
    id: options.id,
    label: options.label,
    nativeKinds: options.nativeKinds,
    herdrIntegration: null,
    binding: "pane",
    turnEvidence: "status",
    // No `resumeArgs` or forks. Model controls and `launch` only for an agent with `settings`; approvals only with `approvals`.
    ...(options.approvals ? { snapshotApprovals: options.approvals.snapshotApprovals, resolveApproval: options.approvals.resolveApproval } : {}),
    ...(options.settings ? {
      launch: options.settings.launch, readConfig: options.settings.readConfig, configure: options.settings.configure,
      catalog: options.settings.catalog,
    } : {}),
    /** Pane-bound: the reader follows the pane's live agent, so it needs the pane. Without one the chat opens read-only. */
    resolveTranscript: async (_ref, ctx) => ctx.pane
      ? { path: `herdr-pane:${ctx.pane.terminalId}`, nativeSessionKey: ctx.pane.terminalId, pane: ctx.pane, cwd: ctx.cwd }
      : null,
    nativeSessionKey: (ref) => ref.value,
    openTranscript: (locator: TranscriptLocator): TranscriptReader => {
      if (!locator.pane) throw new Error(`The ${options.label} adapter follows a pane; the locator carries none.`);
      return new AgentTranscriptReader(spec, locator.pane, locator.cwd ?? "");
    },
    /** Identity is pid plus process start time; a failure to read it means "cannot validate", never "replaced". */
    inspectInput: async ({ pid }) => ({ pid, instanceId: await processInstanceId(pid) }),
    submitPrompt: async (target, text, ctx): Promise<PromptDelivery> => {
      // Registered before the write: the agent may record the prompt before `agent.prompt` returns.
      if (options.clearInputKeys.length) {
        try {
          await ctx.request("pane.send_keys", { pane_id: target.paneId, keys: [...options.clearInputKeys] }, { signal: ctx.signal });
        } catch (error) {
          // Only line-editing keys may have reached the pane; the prompt itself was not sent.
          return { type: "rejected", message: `Could not clear ${options.label}'s input line before the prompt: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
      const withdraw = expectPrompt(ctx.request, target.terminalId, text, ctx.clientMessageId);
      const delivery = await submitHerdrPrompt(target, text, ctx);
      if (delivery.type === "rejected") withdraw();
      return delivery;
    },
    interruptKeys: options.interruptKeys,
    promptWhileWorking: "reject",
    isOccupant: isAgentOccupant,
    blockedHint: options.blockedHint,
  };
}

const deps = defaultLocateDeps;

export const claudeAdapter = createTranscriptAgentAdapter({
  id: "claude",
  label: "Claude Code",
  nativeKinds: ["claude"],
  mapper: mapClaudeRecord,
  locate: (facts, cwd) => locateClaude(facts, cwd, deps()),
  interruptKeys: ["esc"],
  clearInputKeys: CLEAR_LINES,
  settings: {
    launch: { kind: "claude", args: claudeLaunchArgs },
    readConfig: readClaudeConfig,
    configure: configureClaude,
    catalog: async () => claudeConfig({}),
  },
  approvals: { snapshotApprovals: snapshotClaudeApprovals, resolveApproval: resolveClaudeApproval },
  blockedHint: "Claude Code needs approval in its terminal — run: herdr agent attach <target>",
});

export const codexAdapter = createTranscriptAgentAdapter({
  id: "codex",
  label: "Codex",
  nativeKinds: ["codex"],
  mapper: mapCodexRecord,
  // The npm `codex` wrapper runs the native binary as its child, which may be the one holding the rollout open.
  descendants: true,
  locate: (facts, cwd) => locateCodex(facts, cwd, deps()),
  interruptKeys: ["esc"],
  clearInputKeys: CLEAR_LINES,
  settings: {
    launch: { kind: "codex", args: codexLaunchArgs },
    readConfig: readCodexConfig,
    configure: configureCodex,
    catalog: async () => codexConfig({}),
  },
  blockedHint: "Codex needs approval in its terminal — run: herdr agent attach <target>",
});

export const cursorAdapter = createTranscriptAgentAdapter({
  id: "cursor",
  label: "Cursor",
  nativeKinds: ["cursor"],
  mapper: mapCursorRecord,
  locate: (facts, cwd) => locateCursor(facts, cwd, deps()),
  interruptKeys: ["esc"],
  clearInputKeys: CLEAR_LINES,
  blockedHint: "Cursor needs approval in its terminal — run: herdr agent attach <target>",
});

export const dshAdapter = createTranscriptAgentAdapter({
  id: "dsh",
  label: "DSH",
  nativeKinds: ["dsh-tui", "dsh"],
  mapper: mapDshRecord,
  descendants: true,
  locate: (facts, cwd) => locateDsh(facts, cwd, deps()),
  interruptKeys: ["esc"],
  // Not verified for DSH's TUI, so nothing is sent.
  clearInputKeys: [],
  blockedHint: "DSH needs approval in its terminal — run: herdr agent attach <target>",
});

export const transcriptAgentAdapters: readonly HarnessAdapter[] = [claudeAdapter, codexAdapter, cursorAdapter, dshAdapter];
