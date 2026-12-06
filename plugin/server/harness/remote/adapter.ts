import type { HarnessAdapter } from "../types.js";
import { genericAdapter } from "../generic/adapter.js";
import { remoteInstanceId } from "../../herdr/machines.js";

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
};
