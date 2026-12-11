import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { ConfigContext, ConfigTarget, ConfigureResult, HarnessConfig, HarnessMode, HarnessModel } from "../types.js";
import { SAFE_MODEL_ID } from "./claude-settings.js";
import { codexHome } from "./codex.js";
import { readScreen, sendKeys, typeCommand, waitFor, type PaneControl } from "./pane-control.js";

/**
 * Codex's model, reasoning effort and permissions.
 *
 * A new agent gets them as `-m`, `-c model_reasoning_effort=…` and `-s`/`-a` (or `--approve-for-me`). A running one
 * takes `/model <slug> --reasoning=<level>` (for this session only, Codex 0.176) and its `/permissions` menu, where an
 * entry is picked by its number. Model and effort are read back from the footer (`GPT-6-Sol high · <cwd>`); the
 * permission mode from the rollout's `turn_context`, written with each turn.
 */

export const CODEX_MODES: ReadonlyArray<HarnessMode & { picker: string; args: readonly string[] }> = [
  { id: "read-only", label: "Read only", description: "Read files; ask before edits or internet access", picker: "Read Only", args: ["-s", "read-only", "-a", "on-request"] },
  { id: "ask", label: "Ask for approval", description: "Edit the workspace; ask before anything outside it", picker: "Ask for approval", args: ["-s", "workspace-write", "-a", "on-request"] },
  { id: "approve-for-me", label: "Approve for me", description: "Ask only for actions judged unsafe", picker: "Approve for me", args: ["--approve-for-me"] },
  { id: "full-access", label: "Full access", description: "No sandbox and no approvals", picker: "Full Access", args: ["-s", "danger-full-access", "-a", "never"], unattended: true },
];

interface CodexModel { slug: string; label: string; levels: string[]; defaultLevel?: string; listed: boolean }

function readCodexModels(): CodexModel[] {
  try {
    const parsed = JSON.parse(readFileSync(join(codexHome(), "models_cache.json"), "utf8")) as { models?: unknown };
    if (!Array.isArray(parsed.models)) return [];
    return parsed.models.flatMap((entry): CodexModel[] => {
      const model = entry as Record<string, unknown>;
      if (typeof model.slug !== "string") return [];
      const levels = Array.isArray(model.supported_reasoning_levels)
        ? model.supported_reasoning_levels.flatMap((level) => {
          const effort = typeof level === "string" ? level : (level as { effort?: unknown } | null)?.effort;
          return typeof effort === "string" ? [effort] : [];
        }) : [];
      return [{ slug: model.slug, label: typeof model.display_name === "string" ? model.display_name : model.slug, levels,
        ...(typeof model.default_reasoning_level === "string" ? { defaultLevel: model.default_reasoning_level } : {}),
        listed: model.visibility !== "hide" }];
    });
  } catch { return []; }
}

/** Top-level `model` and `model_reasoning_effort` of `config.toml` (before its first table). */
function readCodexDefaults(): { model?: string; effort?: string } {
  let text: string;
  try { text = readFileSync(join(codexHome(), "config.toml"), "utf8"); } catch { return {}; }
  const top = text.split(/^\s*\[/m)[0] ?? "";
  const value = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m").exec(top)?.[1];
  const model = value("model");
  const effort = value("model_reasoning_effort");
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** Model and effort shown in the footer, matched against the known display names. */
export function codexFooter(lines: readonly string[], models: readonly { slug: string; label: string }[]): { model: string; thinkingLevel: string | null } | undefined {
  const byLength = [...models].sort((a, b) => b.label.length - a.label.length);
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 6); index--) {
    const line = lines[index]!.trim();
    for (const model of byLength) {
      if (!line.startsWith(`${model.label} `)) continue;
      const rest = line.slice(model.label.length + 1);
      if (rest.startsWith("· ")) return { model: model.slug, thinkingLevel: null };
      const level = /^(\w+) · /.exec(rest)?.[1];
      if (level) return { model: model.slug, thinkingLevel: level };
    }
  }
  return undefined;
}

/** `local` false: another machine, whose `config.toml` can't be read (this PC's model list stands in for its). */
export function codexConfig(current: { model?: string | null; thinkingLevel?: string | null; mode?: string | null },
  { local = true }: { local?: boolean } = {}): HarnessConfig {
  const all = readCodexModels();
  const defaults = local ? readCodexDefaults() : {};
  const keep = all.filter((model) => model.listed || model.slug === current.model || model.slug === defaults.model);
  if (current.model && !keep.some((model) => model.slug === current.model)) keep.push({ slug: current.model, label: current.model, levels: [], listed: true });
  const models: HarnessModel[] = keep.map((model) => ({
    id: model.slug, label: model.label, provider: "OpenAI", thinkingLevels: model.levels, noOff: true,
    ...(model.defaultLevel ? { defaultThinkingLevel: model.slug === defaults.model && defaults.effort ? defaults.effort : model.defaultLevel } : {}),
  }));
  return {
    model: current.model ?? defaults.model ?? null,
    thinkingLevel: current.thinkingLevel ?? (current.model && current.model !== defaults.model ? null : defaults.effort ?? null),
    models, modes: CODEX_MODES.map(({ picker: _picker, args: _args, ...mode }) => mode), mode: current.mode ?? null,
  };
}

export function codexLaunchArgs(config: ProviderSessionConfig): string[] {
  const args: string[] = [];
  if (config.model) {
    if (!SAFE_MODEL_ID.test(config.model)) throw new Error(`Unknown model ${config.model}`);
    args.push("-m", config.model);
  }
  if (config.thinkingOption && /^\w+$/.test(config.thinkingOption)) args.push("-c", `model_reasoning_effort="${config.thinkingOption}"`);
  const mode = CODEX_MODES.find((entry) => entry.id === config.mode);
  if (mode) args.push(...mode.args);
  return args;
}

export async function readCodexConfig(target: ConfigTarget, signal?: AbortSignal, ctx?: ConfigContext): Promise<HarnessConfig> {
  const snapshot = await ctx?.snapshot().catch(() => null) ?? null;
  let shown: { model: string; thinkingLevel: string | null } | undefined;
  if (target.pane) {
    try { shown = codexFooter(await readScreen({ ...target.pane, ...(signal ? { signal } : {}) }), readCodexModels()); } catch { /* unreadable now */ }
  }
  return codexConfig({
    model: shown?.model ?? snapshot?.model ?? null,
    thinkingLevel: shown ? shown.thinkingLevel : snapshot?.thinkingLevel ?? null,
    mode: snapshot?.mode ?? null,
  }, { local: ctx !== undefined });
}

const CONFIRM_MS = 6000;

export async function configureCodex(target: ConfigTarget, changes: { model?: string; thinkingLevel?: string; mode?: string },
  signal?: AbortSignal, ctx?: ConfigContext): Promise<ConfigureResult> {
  if (!target.pane) return { type: "rejected", code: "unsupported", message: "This Codex agent has no pane to type into" };
  const pane: PaneControl = { ...target.pane, ...(signal ? { signal } : {}) };
  const models = readCodexModels();
  const current = changes.model === undefined || changes.thinkingLevel === undefined ? codexFooter(await readScreen(pane), models) : undefined;
  const slug = changes.model ?? current?.model;
  const model = models.find((entry) => entry.slug === slug);
  const mode = changes.mode !== undefined ? CODEX_MODES.find((entry) => entry.id === changes.mode) : undefined;
  // Everything is checked before anything is typed: a refusal changes nothing.
  if (changes.model !== undefined && !model) return { type: "rejected", code: "invalid_model", message: `Codex does not list the model ${changes.model}; this agent is Codex` };
  if (changes.thinkingLevel !== undefined) {
    if (!model) return { type: "rejected", code: "unknown_model", message: "Codex's current model could not be read from its screen; nothing was changed" };
    if (!model.levels.includes(changes.thinkingLevel)) return { type: "rejected", code: "invalid_thinking", message: `${model.label} takes reasoning ${model.levels.join(", ")}` };
  }
  if (changes.mode !== undefined && !mode) return { type: "rejected", code: "invalid_mode", message: `Unknown permission mode ${changes.mode}` };

  if (model && (changes.model !== undefined || changes.thinkingLevel !== undefined)) {
    const level = changes.thinkingLevel;
    await typeCommand(pane, `/model ${model.slug}${level ? ` --reasoning=${level}` : ""}`);
    const done = await waitFor(async () => {
      const shown = codexFooter(await readScreen(pane), models);
      return shown?.model === model.slug && (level === undefined || shown.thinkingLevel === level) ? true : undefined;
    }, CONFIRM_MS, signal);
    if (!done) return { type: "uncertain", message: `Codex did not show ${model.label}${level ? ` ${level}` : ""} after /model.` };
  }
  let modeSet: string | undefined;
  if (mode) {
    const result = await pickPermission(pane, mode, signal);
    if (result) return result;
    modeSet = mode.id;
  }
  const config = await readCodexConfig(target, signal, ctx);
  return { type: "configured", config: modeSet ? { ...config, mode: modeSet } : config };
}

/** Open `/permissions`, pick the entry by its number, confirm Full Access's warning, and check Codex's reply line. */
async function pickPermission(pane: PaneControl, mode: (typeof CODEX_MODES)[number], signal?: AbortSignal): Promise<ConfigureResult | null> {
  await typeCommand(pane, "/permissions");
  const menu = await waitFor(async () => {
    const lines = await readScreen(pane);
    return lines.some((line) => /Update Model Permissions/.test(line)) ? lines : undefined;
  }, CONFIRM_MS, signal);
  if (!menu) return { type: "uncertain", message: "Codex's permissions menu did not open." };
  const entry = menu.map((line) => /^\s*(?:›\s*)?(\d)\.\s+(.+?)(?:\s+\(current\))?(?:\s{2,}.*)?$/.exec(line)).find((match) => match?.[2]?.trim() === mode.picker);
  if (!entry) {
    await sendKeys(pane, ["esc"]);
    return { type: "rejected", code: "mode_unavailable", message: `Codex's permissions menu has no ${mode.picker} entry here; nothing was changed.` };
  }
  if (menu.some((line) => new RegExp(`^\\s*(?:›\\s*)?\\d\\.\\s+${mode.picker} \\(current\\)`).test(line))) {
    await sendKeys(pane, ["esc"]);
    return null;
  }
  const reply = new RegExp(`Permission selection requested: ${mode.picker}\\b`);
  // An earlier pick of the same entry may still be on screen: wait for one more reply line than the menu screen had.
  const replies = (lines: readonly string[]) => lines.filter((line) => reply.test(line)).length;
  const before = replies(menu);
  await sendKeys(pane, [entry[1]!]);
  const settled = await waitFor(async () => {
    const lines = await readScreen(pane);
    if (lines.some((line) => /Yes, continue anyway/.test(line))) return "confirm" as const;
    return replies(lines) > before ? "done" as const : undefined;
  }, CONFIRM_MS, signal);
  if (settled === "confirm") {
    // Full Access asks once more; choosing it in Paseo is the answer.
    await sendKeys(pane, ["1"]);
    const done = await waitFor(async () => replies(await readScreen(pane)) > before ? true : undefined, CONFIRM_MS, signal);
    if (!done) return { type: "uncertain", message: `Codex did not confirm ${mode.picker}.` };
    return null;
  }
  if (!settled) return { type: "uncertain", message: `Codex did not confirm ${mode.picker}.` };
  return null;
}
