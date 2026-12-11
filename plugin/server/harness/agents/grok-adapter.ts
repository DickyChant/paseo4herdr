import type { HarnessAdapter } from "../types.js";
import { genericAdapter } from "../generic/adapter.js";
import { configureGrok, grokCatalog, grokLaunchArgs, keepGrokDefaults, readGrokConfig } from "./grok-settings.js";

/**
 * Grok Build in a Herdr pane. Its chat works like Generic (sampled terminal text, prompts through `agent.prompt`, Stop as
 * `esc`, turns ended by Herdr's status), plus model, effort and permission-mode controls and starting a new agent with
 * them (grok-settings.ts). No shell input: a Grok pane is never a plain shell.
 */
export const grokAdapter: HarnessAdapter = {
  ...genericAdapter,
  id: "grok",
  label: "Grok",
  nativeKinds: ["grok"],
  shell: undefined,
  launch: { kind: "grok", args: grokLaunchArgs, keepDefaults: keepGrokDefaults },
  readConfig: (target, signal) => readGrokConfig(target, signal),
  configure: (target, changes, signal, ctx) => configureGrok(target, changes, signal, ctx),
  catalog: grokCatalog,
  blockedHint: "Grok needs approval in its terminal — run: herdr agent attach <target>",
};
