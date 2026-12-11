import { readFileSync } from "node:fs";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { ConfigContext, ConfigTarget, ConfigureResult, HarnessConfig, HarnessMode, HarnessModel } from "../types.js";
import { matches, readScreen, sendKeys, sleep, typeCommand, waitFor, type PaneControl } from "./pane-control.js";

/**
 * Claude Code's model, effort and permission mode.
 *
 * A new agent gets them as `--model`, `--effort` and `--permission-mode`. A running one takes `/model <id>` and
 * `/effort <level>` typed at its prompt (both recorded in its session file, which is how a change is confirmed), and
 * cycles its permission mode with Shift+Tab (shown in its footer, which is read back after every press).
 *
 * Claude Code saves `/model` and `/effort` as the default for new sessions. A change made from Paseo is for this chat
 * only, like Codex's, so the plugin puts the two saved defaults back afterwards; the running agent keeps the new
 * choice (verified with Claude Code 2.1.341).
 */

/** The models Claude Code offers by alias; a model found in a session file and not listed here is added to the list. */
export const CLAUDE_MODELS: ReadonlyArray<{ id: string; label: string; alias: string }> = [
  { id: "claude-fable-5-2", label: "Fable 5.2", alias: "fable" },
  { id: "claude-opus-5-5", label: "Opus 5.5", alias: "opus" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", alias: "sonnet" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", alias: "haiku" },
];
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export const CLAUDE_MODES: readonly HarnessMode[] = [
  { id: "manual", label: "Manual", description: "Ask before edits and commands" },
  { id: "acceptEdits", label: "Accept edits", description: "Edit files without asking" },
  { id: "plan", label: "Plan", description: "Plan first; change nothing" },
  { id: "auto", label: "Auto", description: "Claude's classifier approves safe actions" },
  { id: "dontAsk", label: "Don't ask", description: "Deny anything not already allowed" },
  { id: "bypassPermissions", label: "Bypass permissions", description: "Run everything without asking", unattended: true },
];

/** Footer text of each mode Shift+Tab can reach. */
const FOOTER_MODES: ReadonlyArray<[RegExp, string]> = [
  [/\bplan mode on\b/i, "plan"],
  [/\bauto mode on\b/i, "auto"],
  [/\bmanual mode on\b/i, "manual"],
  [/\baccept edits on\b/i, "acceptEdits"],
  [/\bbypass permissions on\b/i, "bypassPermissions"],
  [/\bdon'?t ask (?:mode )?on\b/i, "dontAsk"],
];

/** A model alias, display name (`Opus 5.5`, from `/model`'s reply) or full id, as the full id. */
export function claudeModelId(name: string): string {
  const trimmed = name.trim().replace(/^`|`$/g, "").replace(/\s*\(.*\)\s*$/, "");
  const known = CLAUDE_MODELS.find((model) => model.alias === trimmed.toLowerCase() || model.label.toLowerCase() === trimmed.toLowerCase());
  if (known) return known.id;
  if (/^claude-/.test(trimmed)) return trimmed;
  return /^[A-Za-z]+ \d+(?:\.\d+)*$/.test(trimmed) ? `claude-${trimmed.toLowerCase().replace(/[ .]/g, "-")}` : trimmed;
}

/** Claude Code's permission mode as recorded in its session file, as one of {@link CLAUDE_MODES}. */
export function claudeModeId(recorded: string): string {
  return recorded === "default" ? "manual" : recorded;
}

/** `Set model to `X`` and `Set effort level to x` replies of `/model` and `/effort`. */
export function claudeSettingsReply(text: string): { model?: string; thinkingLevel?: string } | undefined {
  const model = MODEL_REPLY.exec(text)?.[1];
  if (model) return { model: claudeModelId(model) };
  const effort = EFFORT_REPLY.exec(text)?.[1];
  return effort ? { thinkingLevel: effort } : undefined;
}

export function claudeFooterMode(lines: readonly string[]): string | undefined {
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 6); index--) {
    for (const [pattern, mode] of FOOTER_MODES) if (pattern.test(lines[index]!)) return mode;
  }
  return undefined;
}

/** The start banner's `Haiku 5.5 with low effort`: what a session that has not answered yet runs with. */
export function claudeBanner(lines: readonly string[]): { model: string; thinkingLevel?: string } | undefined {
  for (const line of lines.slice(0, 12)) {
    const match = /\b([A-Z][a-z]+ \d+(?:\.\d+)*)(?: \([^)]*\))?(?: with (\w+) effort)?\s+·\s/.exec(line);
    if (match && /[▐▛▜▝█]/.test(line)) return { model: claudeModelId(match[1]!), ...(match[2] ? { thinkingLevel: match[2] } : {}) };
  }
  return undefined;
}

/** The footer's effort indicator, `◐ medium · /effort`, shown while the level differs from the model default. */
export function claudeFooterEffort(lines: readonly string[]): string | undefined {
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 8); index--) {
    const level = /\b(low|medium|high|xhigh|max) · \/effort\b/.exec(lines[index]!)?.[1];
    if (level) return level;
  }
  return undefined;
}

const MODEL_REPLY = /Set model to `?([^`\n]+?)`?(?: and saved| for this session|\s*$)/;
const EFFORT_REPLY = /Set effort level to (\w+)/;

/** The newest `/model` and `/effort` replies still on screen. */
function lastReply(lines: readonly string[]): { model?: string; thinkingLevel?: string } {
  const model = matches(lines, MODEL_REPLY).at(-1)?.[1];
  const level = matches(lines, EFFORT_REPLY).at(-1)?.[1];
  return { ...(model ? { model: claudeModelId(model) } : {}), ...(level ? { thinkingLevel: level } : {}) };
}

function settingsPath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
}

interface SavedDefaults { model?: unknown; modelSettings?: unknown }

function readDefaultsSync(): SavedDefaults {
  try { return JSON.parse(readFileSync(settingsPath(), "utf8")) as SavedDefaults; } catch { return {}; }
}

function savedEffort(defaults: SavedDefaults, model: string): string | undefined {
  const entry = (defaults.modelSettings as Record<string, { effortLevel?: unknown }> | undefined)?.[model];
  return typeof entry?.effortLevel === "string" ? entry.effortLevel : undefined;
}

/** The model list, with `current` (and any model the session file names) included. */
export function claudeConfig(current: { model?: string | null; thinkingLevel?: string | null; mode?: string | null },
  { local = true }: { local?: boolean } = {}): HarnessConfig {
  // Another machine's saved defaults can't be read; this PC's would be wrong there.
  const defaults = local ? readDefaultsSync() : {};
  const configured = typeof defaults.model === "string" ? claudeModelId(defaults.model) : null;
  const ids = [...CLAUDE_MODELS.map((model) => model.id)];
  for (const extra of [configured, current.model]) if (extra && !ids.includes(extra)) ids.push(extra);
  const models: HarnessModel[] = ids.map((id) => ({
    id, label: CLAUDE_MODELS.find((model) => model.id === id)?.label ?? id, provider: "Anthropic",
    thinkingLevels: CLAUDE_EFFORTS, noOff: true,
    ...(savedEffort(defaults, id) ? { defaultThinkingLevel: savedEffort(defaults, id) } : {}),
  }));
  const model = current.model ?? configured;
  return {
    model, thinkingLevel: current.thinkingLevel ?? (model ? savedEffort(defaults, model) ?? null : null), models,
    modes: CLAUDE_MODES, defaultMode: "manual", mode: current.mode ?? null,
  };
}

/** Model ids are typed into a shell (Herdr's agent.start) or the agent's prompt: letters, digits and `._-[]` only. */
export const SAFE_MODEL_ID = /^[A-Za-z0-9._\-[\]]+$/;

export function claudeLaunchArgs(config: ProviderSessionConfig): string[] {
  const args: string[] = [];
  if (config.model) {
    if (!SAFE_MODEL_ID.test(config.model)) throw new Error(`Unknown model ${config.model}`);
    args.push("--model", config.model);
  }
  if (config.thinkingOption && (CLAUDE_EFFORTS as readonly string[]).includes(config.thinkingOption)) args.push("--effort", config.thinkingOption);
  if (config.mode && CLAUDE_MODES.some((mode) => mode.id === config.mode)) args.push("--permission-mode", config.mode);
  return args;
}

/** Live state: the session file for model and effort, the footer for the mode (Shift+Tab changes are not recorded at once). */
export async function readClaudeConfig(target: ConfigTarget, signal?: AbortSignal, ctx?: ConfigContext): Promise<HarnessConfig> {
  const snapshot = await ctx?.snapshot().catch(() => null) ?? null;
  let mode: string | undefined;
  let banner: ReturnType<typeof claudeBanner>;
  let shown: { model?: string; thinkingLevel?: string } = {};
  let footerEffort: string | undefined;
  if (target.pane) {
    try {
      const lines = await readScreen({ ...target.pane, ...(signal ? { signal } : {}) });
      mode = claudeFooterMode(lines);
      banner = claudeBanner(lines);
      shown = lastReply(lines);
      footerEffort = claudeFooterEffort(lines);
    } catch { /* unreadable now */ }
  }
  // The session file is newer than the screen once it names a model; before the first answer (or with no session file,
  // on another machine) the screen's latest /model reply, then the start banner, say it.
  return claudeConfig({
    model: snapshot?.model ?? shown.model ?? banner?.model ?? null,
    thinkingLevel: snapshot?.thinkingLevel ?? footerEffort ?? shown.thinkingLevel ?? banner?.thinkingLevel ?? null,
    mode: mode ?? snapshot?.mode ?? null,
  }, { local: ctx !== undefined });
}

const CONFIRM_MS = 8000;
const PRESS_MS = 1500;

export async function configureClaude(target: ConfigTarget, changes: { model?: string; thinkingLevel?: string; mode?: string },
  signal?: AbortSignal, ctx?: ConfigContext): Promise<ConfigureResult> {
  if (!target.pane) return { type: "rejected", code: "unsupported", message: "This Claude Code agent has no pane to type into" };
  const pane: PaneControl = { ...target.pane, ...(signal ? { signal } : {}) };
  // Everything is checked before anything is typed: a refusal changes nothing.
  const model = changes.model !== undefined ? claudeModelId(changes.model) : undefined;
  if (model !== undefined && (!SAFE_MODEL_ID.test(model) || !/^claude-/.test(model))) {
    return { type: "rejected", code: "invalid_model", message: `${changes.model} is not a Claude model; this agent is Claude Code` };
  }
  if (changes.thinkingLevel !== undefined && !(CLAUDE_EFFORTS as readonly string[]).includes(changes.thinkingLevel)) {
    return { type: "rejected", code: "invalid_thinking", message: `Claude Code's effort is one of ${CLAUDE_EFFORTS.join(", ")}` };
  }
  if (changes.mode !== undefined && !CLAUDE_MODES.some((mode) => mode.id === changes.mode)) {
    return { type: "rejected", code: "invalid_mode", message: `Unknown permission mode ${changes.mode}` };
  }
  // On this PC the session file confirms a change and the saved defaults are put back; on another machine (no `ctx`)
  // only the screen can confirm it, and that machine's saved defaults change as they would from its terminal.
  const before = ctx ? await ctx.snapshot() : null;
  const saved = ctx ? await readSavedDefaults() : null;
  /** Type `command`, then wait until the session file (or, without one, one more reply line on screen) shows `want`. */
  const run = async (command: string, field: "model" | "thinkingLevel", reply: RegExp, want: string, normalize: (value: string) => string) => {
    const count = ctx ? 0 : matches(await readScreen(pane), reply).length;
    await typeCommand(pane, command);
    return waitFor(async () => {
      if (ctx) return (await ctx.snapshot())?.[field] === want ? true : undefined;
      const found = matches(await readScreen(pane), reply);
      return found.length > count && normalize(found.at(-1)![1]!) === want ? true : undefined;
    }, CONFIRM_MS, signal);
  };
  let typed = false;
  try {
    if (model !== undefined && model !== before?.model) {
      typed = true;
      if (!await run(`/model ${model}`, "model", MODEL_REPLY, model, claudeModelId)) return { type: "uncertain", message: `Claude Code did not confirm the switch to ${model}.` };
    }
    const level = changes.thinkingLevel;
    if (level !== undefined && (!ctx || (await ctx.snapshot())?.thinkingLevel !== level)) {
      typed = true;
      if (!await run(`/effort ${level}`, "thinkingLevel", EFFORT_REPLY, level, (value) => value)) return { type: "uncertain", message: `Claude Code did not confirm effort ${level}.` };
    }
    if (changes.mode !== undefined) {
      const result = await cycleMode(pane, changes.mode, signal);
      if (result) return result;
    }
  } finally {
    // Claude Code writes the file around the time it prints its reply; wait a moment so the restore comes after it.
    if (typed && saved) await sleep(700).then(() => restoreSavedDefaults(saved)).catch(() => {});
  }
  return { type: "configured", config: await readClaudeConfig(target, signal, ctx) };
}

/** Shift+Tab until the footer shows `mode`; a full cycle without it is a refusal (and leaves the mode where it began). */
async function cycleMode(pane: PaneControl, mode: string, signal?: AbortSignal): Promise<ConfigureResult | null> {
  const first = claudeFooterMode(await readScreen(pane));
  if (first === mode) return null;
  if (!first) return { type: "rejected", code: "unknown_mode", message: "Claude Code's current permission mode could not be read from its screen; nothing was changed" };
  let current = first;
  for (let presses = 0; presses < 8; presses++) {
    await sendKeys(pane, ["shift+tab"]);
    const previous = current;
    const next = await waitFor(async () => {
      const seen = claudeFooterMode(await readScreen(pane));
      return seen && seen !== previous ? seen : undefined;
    }, PRESS_MS, signal, 150);
    if (!next) return { type: "uncertain", message: "Claude Code's permission mode did not change on Shift+Tab." };
    current = next;
    if (current === mode) return null;
    if (current === first) {
      const label = CLAUDE_MODES.find((entry) => entry.id === mode)?.label ?? mode;
      return { type: "rejected", code: "mode_unavailable", message: `${label} is not in this agent's Shift+Tab cycle; start a new agent in that mode instead. Nothing was changed.` };
    }
  }
  return { type: "uncertain", message: "Claude Code's permission mode did not settle." };
}

/** The two keys `/model` and `/effort` overwrite, as they were before the change; null when the file can't be read. */
async function readSavedDefaults(): Promise<{ model: unknown; modelSettings: unknown } | null> {
  try {
    const parsed = JSON.parse(await readFile(settingsPath(), "utf8")) as Record<string, unknown>;
    return { model: parsed.model, modelSettings: parsed.modelSettings };
  } catch { return null; }
}

/** Put `model` and `modelSettings` back as they were; every other key is kept as Claude Code left it. */
async function restoreSavedDefaults(saved: { model: unknown; modelSettings: unknown }): Promise<void> {
  const path = settingsPath();
  const text = await readFile(path, "utf8");
  const parsed = JSON.parse(text) as Record<string, unknown>;
  if (JSON.stringify(parsed.model) === JSON.stringify(saved.model) && JSON.stringify(parsed.modelSettings) === JSON.stringify(saved.modelSettings)) return;
  for (const key of ["model", "modelSettings"] as const) {
    if (saved[key] === undefined) delete parsed[key]; else parsed[key] = saved[key];
  }
  const temp = `${path}.paseo-herdr-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: (await stat(path)).mode & 0o777 });
  await rename(temp, path);
}
