import type { HarnessAdapter } from "../types.js";
import { remoteKindSettings, unionCatalog } from "../agents/kind-settings.js";
import { genericAdapter } from "../generic/adapter.js";
import { remoteInstanceId } from "../../herdr/machines.js";
import { resolveClaudeApproval, snapshotClaudeApprovals } from "../agents/claude-approvals.js";

/**
 * Agents on the user's other Herdr machines (saved SSH machines, `herdr --machine`). Every kind is handled in Generic mode:
 * the chat shows sampled terminal text (`pane.read`), prompts go through `agent.prompt` and Stop sends `esc`, all forwarded
 * by the provider's machine request (server/herdr/machines.ts). Structured transcripts are not read on remote machines:
 * the session files live there and the CLI forwards no file reads.
 *
 * Differences from the local Generic adapter:
 * - No shell input (`shell` is absent): a remote plain shell is never typed into.
 * - Identity is the pid plus Herdr's report of the foreground leader (no `/proc` or `ps` over the CLI); see `remoteInstanceId`.
 * - Its own adapter id (`remote`, provider `herdr-remote`), so a remote binding never reaches a local provider and the
 *   resolver for remote work is this adapter alone.
 */
export const remoteAdapter: HarnessAdapter = {
  ...genericAdapter,
  id: "remote",
  label: "Remote",
  shell: undefined,
  inspectInput: async ({ pid, pane }) => ({ pid, instanceId: remoteInstanceId(pid, pane?.process) }),
  blockedHint: "The agent needs approval in its terminal on the other machine; answer it there (herdr --remote <machine>).",
  // Claude Code, Codex and Grok: model, effort and mode, read from and typed into the remote terminal (kind-settings.ts).
  readConfig: async (target, signal) => {
    const settings = remoteKindSettings[target.pane?.kind ?? ""];
    if (!settings) throw new Error("No settings for this kind of agent");
    // The provider's model list is shared by every remote chat, so a read keeps all kinds' models (its own first).
    const [config, all] = await Promise.all([settings.read(target, signal), unionCatalog(remoteKindSettings)]);
    return { ...config, models: [...config.models, ...all.models.filter((model) => !config.models.some((own) => own.id === model.id))] };
  },
  configure: async (target, changes, signal) => {
    const settings = remoteKindSettings[target.pane?.kind ?? ""];
    if (!settings) return { type: "rejected", code: "unsupported", message: "This kind of agent has no settings Paseo can change" };
    return settings.configure(target, changes, signal);
  },
  catalog: () => unionCatalog(remoteKindSettings),
  // Claude Code's dialogs are read from the screen and answered with keys, both of which Herdr forwards. Other kinds
  // keep the terminal-only notice.
  snapshotApprovals: async (target, cursor, signal) =>
    target.pane?.kind === "claude" ? snapshotClaudeApprovals(target, cursor, signal) : "unsupported",
  resolveApproval: async (target, id, decision, signal) =>
    target.pane?.kind === "claude" ? resolveClaudeApproval(target, id, decision, signal)
      : { type: "rejected", code: "unavailable", message: "Only Claude Code's dialogs can be answered from Paseo" },
};
