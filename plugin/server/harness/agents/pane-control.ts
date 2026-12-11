import { PaneReadResultSchema } from "../../herdr/schema.js";
import type { HerdrRequestFn } from "../types.js";

/**
 * Typing into an agent's terminal and reading its screen, for settings that the agent only takes as typed commands or
 * key presses (Claude Code's `/model`, `/effort` and Shift+Tab, Codex's `/model` and `/permissions`). Only called while
 * the agent is idle: the session refuses a change during a turn.
 */
export interface PaneControl {
  paneId: string;
  request: HerdrRequestFn;
  signal?: AbortSignal;
}

/** Ctrl+U empties one input line; a multi-line draft needs one per line. Same as the prompt path. */
const CLEAR_LINES = Array.from({ length: 16 }, () => "ctrl+u");

const opts = (pane: PaneControl) => (pane.signal ? { signal: pane.signal } : {});

/** The visible screen, one string per line, trailing spaces removed. */
export async function readScreen(pane: PaneControl): Promise<string[]> {
  const reply = PaneReadResultSchema.parse(await pane.request("pane.read",
    { pane_id: pane.paneId, source: "visible", strip_ansi: true }, opts(pane)));
  return reply.read.text.split("\n").map((line) => line.trimEnd());
}

export async function sendKeys(pane: PaneControl, keys: readonly string[]): Promise<void> {
  await pane.request("pane.send_keys", { pane_id: pane.paneId, keys: [...keys] }, opts(pane));
}

/**
 * Empty the input line, then type `text` and press Enter with Herdr's `agent.prompt`, which refuses a pane whose
 * foreground is not the detected agent (or a blocked one) before writing, and types a slash command without letting the
 * TUI's completion menu take the Enter (Grok's `/model` menu would). Also forwarded to agents on other machines.
 */
export async function typeCommand(pane: PaneControl, text: string): Promise<void> {
  await sendKeys(pane, CLEAR_LINES);
  await pane.request("agent.prompt", { target: pane.paneId, text }, opts(pane));
}

/** Lines of the screen matching `pattern`, as their match results (for "one more reply than before" checks). */
export function matches(lines: readonly string[], pattern: RegExp): RegExpExecArray[] {
  return lines.flatMap((line) => { const match = pattern.exec(line); return match ? [match] : []; });
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("aborted")); return; }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error("aborted")); };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Poll `check` until it returns a value (not undefined) or `ms` passes; a throwing check counts as "not yet". */
export async function waitFor<T>(check: () => Promise<T | undefined>, ms: number, signal?: AbortSignal, step = 250): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    let value: T | undefined;
    try { value = await check(); } catch (error) { if (signal?.aborted) throw error; }
    if (value !== undefined) return value;
    if (Date.now() >= end) return undefined;
    await sleep(step, signal);
  }
}
