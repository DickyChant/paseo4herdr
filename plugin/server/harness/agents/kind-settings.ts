import type { ConfigContext, ConfigTarget, ConfigureResult, HarnessConfig, HarnessModel } from "../types.js";
import { claudeConfig, configureClaude, readClaudeConfig } from "./claude-settings.js";
import { codexConfig, configureCodex, readCodexConfig } from "./codex-settings.js";
import { configureGrok, grokCatalog, readGrokConfig } from "./grok-settings.js";

/**
 * Settings by Herdr agent kind, for adapters that serve several kinds (agents on other machines). There the session file
 * is out of reach: everything is read from and confirmed on the screen, and the machine's own saved defaults are neither
 * read nor put back. Model lists come from this PC (Claude Code's fixed list, Codex's model cache, `grok models`).
 */
export interface KindSettings {
  catalog(): Promise<HarnessConfig>;
  read(target: ConfigTarget, signal?: AbortSignal): Promise<HarnessConfig>;
  configure(target: ConfigTarget, changes: { model?: string; thinkingLevel?: string; mode?: string }, signal?: AbortSignal): Promise<ConfigureResult>;
}

const NO_CTX: ConfigContext | undefined = undefined;

export const remoteKindSettings: Readonly<Record<string, KindSettings>> = {
  claude: {
    catalog: async () => claudeConfig({}, { local: false }),
    read: (target, signal) => readClaudeConfig(target, signal, NO_CTX),
    configure: (target, changes, signal) => configureClaude(target, changes, signal, NO_CTX),
  },
  codex: {
    catalog: async () => codexConfig({}, { local: false }),
    read: (target, signal) => readCodexConfig(target, signal, NO_CTX),
    configure: (target, changes, signal) => configureCodex(target, changes, signal, NO_CTX),
  },
  grok: {
    catalog: grokCatalog,
    read: (target, signal) => readGrokConfig(target, signal),
    configure: (target, changes, signal) => configureGrok(target, changes, signal, NO_CTX),
  },
};

/**
 * One provider's model list for agents of several kinds: Paseo asks a provider, not a chat, for its models. A model of
 * another kind than the chat's agent is refused when picked; the chat's own modes come with its config.
 */
export async function unionCatalog(settings: Readonly<Record<string, KindSettings>>): Promise<HarnessConfig> {
  const models: HarnessModel[] = [];
  for (const kind of Object.values(settings)) {
    try {
      for (const model of (await kind.catalog()).models) if (!models.some((known) => known.id === model.id)) models.push(model);
    } catch { /* that kind's list is unavailable now */ }
  }
  return { model: null, thinkingLevel: null, models };
}
