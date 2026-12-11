import { execFile } from "node:child_process";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { ConfigContext, ConfigTarget, ConfigureResult, HarnessConfig, HarnessMode, HarnessModel } from "../types.js";
import { SAFE_MODEL_ID } from "./claude-settings.js";
import { readScreen, sendKeys, sleep, typeCommand, waitFor, type PaneControl } from "./pane-control.js";

/**
 * Grok Build's model, reasoning effort and permission mode.
 *
 * A new agent gets `-m`, `--reasoning-effort` and `--permission-mode`. A running one takes `/model <id> [effort]` and
 * `/effort <level>`, and cycles its mode with Shift+Tab (Normal (ask), Plan, Auto-review, Always-approve). Everything is
 * read back from the input box's bottom border, `╰──── Grok 4.6 (low) · plan ─╯` (Grok Build 2.0.15).
 *
 * Grok saves a model, effort or mode change as the default for new sessions (`~/.grok/config.toml`). A change made from
 * Paseo is for this chat only, so on this PC the file is put back afterwards when nothing else in it changed; the
 * running agent keeps the new choice (verified).
 */

export const GROK_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

export const GROK_MODES: readonly HarnessMode[] = [
  { id: "default", label: "Ask", description: "Ask before edits and commands" },
  { id: "acceptEdits", label: "Accept edits", description: "Edit files without asking" },
  { id: "plan", label: "Plan", description: "Plan first; change nothing" },
  { id: "auto", label: "Auto-review", description: "A safety check approves safe actions" },
  { id: "dontAsk", label: "Don't ask", description: "Only pre-approved tools" },
  { id: "bypassPermissions", label: "Always-approve", description: "Run everything without asking", unattended: true },
];

/** The footer's mode word, as one of {@link GROK_MODES}. */
const FOOTER_MODES: Readonly<Record<string, string>> = { ask: "default", plan: "plan", "auto-review": "auto", "always-approve": "bypassPermissions" };

export interface GrokFooter { label: string; thinkingLevel: string | null; mode: string | null }

/** `Grok 4.6 (low) · plan` from the input box's bottom border. */
export function grokFooter(lines: readonly string[]): GrokFooter | undefined {
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 6); index--) {
    const line = lines[index]!;
    if (!line.includes("╰") || !line.includes("╯")) continue;
    const inner = line.replace(/[╰╯─]/g, " ").replace(/\s+/g, " ").trim();
    if (!inner) return undefined;
    const match = /^(.+?)(?: \((\w+)\))?(?: · ([\w-]+))?$/.exec(inner);
    if (!match) return undefined;
    return { label: match[1]!, thinkingLevel: match[2] ?? null, mode: match[3] ? FOOTER_MODES[match[3]] ?? match[3] : null };
  }
  return undefined;
}

const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Whether the footer's display name (`Grok 4.6`, `Opus 5.5`) is model `id` (`grok-4.6`, `claude-opus-5-5`). */
export function grokNames(id: string, label: string): boolean {
  const a = norm(id);
  const b = norm(label);
  return a === b || a.endsWith(`-${b}`);
}

let modelCache: { at: number; ids: string[] } | null = null;
const MODEL_TTL_MS = 10 * 60_000;

/** `grok models`: the ids after `-` or `*`, without the `default` alias. Cached; empty when Grok can't be run. */
export function parseGrokModels(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const id = /^\s*[-*]\s+(\S+)/.exec(line)?.[1];
    return id && id !== "default" ? [id] : [];
  });
}

/** Tests: use these ids instead of running `grok models` (null: run it again). */
export function setGrokModels(ids: string[] | null): void {
  modelCache = ids ? { at: Number.POSITIVE_INFINITY, ids } : null;
}

async function grokModels(): Promise<string[]> {
  if (modelCache && (modelCache.at === Number.POSITIVE_INFINITY || Date.now() - modelCache.at < MODEL_TTL_MS)) return modelCache.ids;
  const text = await new Promise<string>((resolve) => {
    execFile("grok", ["models"], { timeout: 20_000, maxBuffer: 1 << 20 }, (error, stdout) => resolve(error ? "" : stdout));
  });
  const ids = parseGrokModels(text);
  if (ids.length) modelCache = { at: Date.now(), ids };
  return ids;
}

export function grokConfig(ids: readonly string[], current: { model?: string | null; thinkingLevel?: string | null; mode?: string | null }): HarnessConfig {
  const all = [...ids];
  if (current.model && !all.includes(current.model)) all.push(current.model);
  const models: HarnessModel[] = all.map((id) => ({ id, label: id, provider: "Grok", thinkingLevels: GROK_EFFORTS, noOff: true }));
  return { model: current.model ?? null, thinkingLevel: current.thinkingLevel ?? null, models, modes: GROK_MODES, defaultMode: "auto", mode: current.mode ?? null };
}

export async function grokCatalog(): Promise<HarnessConfig> {
  return grokConfig(await grokModels(), {});
}

export function grokLaunchArgs(config: ProviderSessionConfig): string[] {
  const args: string[] = [];
  if (config.model) {
    if (!SAFE_MODEL_ID.test(config.model)) throw new Error(`Unknown model ${config.model}`);
    args.push("-m", config.model);
  }
  if (config.thinkingOption && (GROK_EFFORTS as readonly string[]).includes(config.thinkingOption)) args.push("--reasoning-effort", config.thinkingOption);
  if (config.mode && GROK_MODES.some((mode) => mode.id === config.mode)) args.push("--permission-mode", config.mode);
  return args;
}

function modelOf(ids: readonly string[], label: string): string {
  return ids.find((id) => grokNames(id, label)) ?? label;
}

export async function readGrokConfig(target: ConfigTarget, signal?: AbortSignal): Promise<HarnessConfig> {
  const ids = await grokModels();
  let footer: GrokFooter | undefined;
  if (target.pane) {
    try { footer = grokFooter(await readScreen({ ...target.pane, ...(signal ? { signal } : {}) })); } catch { /* unreadable now */ }
  }
  return grokConfig(ids, { model: footer ? modelOf(ids, footer.label) : null, thinkingLevel: footer?.thinkingLevel ?? null, mode: footer?.mode ?? null });
}

const CONFIRM_MS = 8000;
const PRESS_MS = 1500;

/** `ctx` present = this PC (Grok's saved defaults are put back); absent = another machine. */
export async function configureGrok(target: ConfigTarget, changes: { model?: string; thinkingLevel?: string; mode?: string },
  signal?: AbortSignal, ctx?: ConfigContext): Promise<ConfigureResult> {
  if (!target.pane) return { type: "rejected", code: "unsupported", message: "This Grok agent has no pane to type into" };
  const pane: PaneControl = { ...target.pane, ...(signal ? { signal } : {}) };
  if (changes.model !== undefined && !SAFE_MODEL_ID.test(changes.model)) return { type: "rejected", code: "invalid_model", message: `Unknown model ${changes.model}` };
  if (changes.thinkingLevel !== undefined && !(GROK_EFFORTS as readonly string[]).includes(changes.thinkingLevel)) {
    return { type: "rejected", code: "invalid_thinking", message: `Grok's effort is one of ${GROK_EFFORTS.join(", ")}` };
  }
  if (changes.mode !== undefined && !GROK_MODES.some((mode) => mode.id === changes.mode)) {
    return { type: "rejected", code: "invalid_mode", message: `Unknown permission mode ${changes.mode}` };
  }
  const known = await grokModels();
  if (changes.model !== undefined && known.length && !known.includes(changes.model)) {
    return { type: "rejected", code: "invalid_model", message: `Grok does not list the model ${changes.model}` };
  }
  const first = grokFooter(await readScreen(pane));
  if (!first) return { type: "rejected", code: "unknown_state", message: "Grok's model line could not be read from its screen; nothing was changed" };
  const saved = ctx ? await readConfigText() : null;
  let typed = false;
  try {
    const model = changes.model;
    const level = changes.thinkingLevel;
    if (model !== undefined && !grokNames(model, first.label)) {
      typed = true;
      await typeCommand(pane, `/model ${model}${level ? ` ${level}` : ""}`);
      const done = await waitFor(async () => {
        const now = grokFooter(await readScreen(pane));
        return now && grokNames(model, now.label) && (!level || now.thinkingLevel === level) ? true : undefined;
      }, CONFIRM_MS, signal);
      if (!done) return { type: "uncertain", message: `Grok did not show ${model}${level ? ` (${level})` : ""} after /model.` };
    } else if (level !== undefined && first.thinkingLevel !== level) {
      typed = true;
      await typeCommand(pane, `/effort ${level}`);
      const done = await waitFor(async () => grokFooter(await readScreen(pane))?.thinkingLevel === level ? true : undefined, CONFIRM_MS, signal);
      if (!done) return { type: "uncertain", message: `Grok did not show effort ${level}.` };
    }
    if (changes.mode !== undefined) {
      typed = true;
      const result = await cycleGrokMode(pane, changes.mode, signal);
      if (result) return result;
    }
  } finally {
    if (typed && saved !== null) await sleep(700).then(() => restoreConfig(saved)).catch(() => {});
  }
  return { type: "configured", config: await readGrokConfig(target, signal) };
}

async function cycleGrokMode(pane: PaneControl, mode: string, signal?: AbortSignal): Promise<ConfigureResult | null> {
  const label = GROK_MODES.find((entry) => entry.id === mode)?.label ?? mode;
  const first = grokFooter(await readScreen(pane))?.mode ?? null;
  if (first === mode) return null;
  let current = first;
  for (let presses = 0; presses < 8; presses++) {
    await sendKeys(pane, ["shift+tab"]);
    const previous = current;
    const next = await waitFor(async () => {
      const seen = grokFooter(await readScreen(pane));
      return seen && seen.mode !== previous ? { mode: seen.mode } : undefined;
    }, PRESS_MS, signal, 150);
    if (!next) return { type: "uncertain", message: "Grok's mode did not change on Shift+Tab." };
    current = next.mode;
    if (current === mode) return null;
    if (current === first) return { type: "rejected", code: "mode_unavailable", message: `${label} is not in this agent's Shift+Tab cycle; start a new agent in that mode instead. Nothing was changed.` };
  }
  return { type: "uncertain", message: "Grok's mode did not settle." };
}

/** Grok saves `-m` and `--reasoning-effort` as its defaults when it starts; see {@link LaunchSpec.keepDefaults}. */
export async function keepGrokDefaults(): Promise<(() => Promise<void>) | null> {
  const before = await readConfigText();
  return before === null ? null : async () => { await sleep(700); await restoreConfig(before); };
}

function configPath(): string {
  return join(process.env.GROK_HOME || join(homedir(), ".grok"), "config.toml");
}

async function readConfigText(): Promise<string | null> {
  try { return await readFile(configPath(), "utf8"); } catch { return null; }
}

/** Lines Grok writes for a model, effort or mode change. */
const SAVED_LINE = /^\s*(?:default|default_reasoning_effort|permission_mode)\s*=|^\s*\[(?:models|ui)\]\s*$|^\s*$/;

/** Whether `after` differs from `before` only in the lines Grok writes for a saved default. */
export function onlyDefaultsChanged(before: string, after: string): boolean {
  const count = (text: string) => {
    const lines = new Map<string, number>();
    for (const line of text.split("\n")) lines.set(line, (lines.get(line) ?? 0) + 1);
    return lines;
  };
  const a = count(before);
  const b = count(after);
  for (const line of new Set([...a.keys(), ...b.keys()])) {
    if ((a.get(line) ?? 0) !== (b.get(line) ?? 0) && !SAVED_LINE.test(line)) return false;
  }
  return true;
}

/** Put the file back as it was, unless something other than the saved defaults changed in it meanwhile. */
async function restoreConfig(before: string): Promise<void> {
  const path = configPath();
  const after = await readFile(path, "utf8");
  if (after === before || !onlyDefaultsChanged(before, after)) return;
  const temp = `${path}.paseo-herdr-${process.pid}`;
  await writeFile(temp, before, { mode: (await stat(path)).mode & 0o777 });
  await rename(temp, path);
}
