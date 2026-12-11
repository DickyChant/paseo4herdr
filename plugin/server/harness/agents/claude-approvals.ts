import { createHash } from "node:crypto";
import type {
  ApprovalSnapshot, ConfigTarget, Decision, DecisionRecord, PendingDecision, PendingQuestionItem, QuestionAnswer, ResolveResult,
} from "../types.js";
import { readScreen, sendKeys, sleep, waitFor, type PaneControl } from "./pane-control.js";

/**
 * Claude Code's permission and question dialogs, answered from Paseo.
 *
 * Claude Code keeps no machine-readable record of a dialog while it is open, so the dialog is read from the terminal
 * screen (which also works for an agent on another machine) and answered with the keys a person would press, all checked
 * on a test agent (Claude Code 2.1.346):
 * - a permission dialog lists numbered choices under "Do you want to …?"; a number picks one at once ("1. Yes",
 *   "N. No");
 * - a question dialog (AskUserQuestion) shows one question at a time under an `Ask` tab row. A number picks an option
 *   of a single-choice question and moves to the next one; in a multiple-choice question a number toggles an option and
 *   → moves on; the last choice, "Type something else", takes typed text. With more than one question a Submit page
 *   ends it ("1. Submit answers"). Esc cancels the dialog.
 * Claude Code writes the AskUserQuestion call to its session file only after the dialog closes, and the screen shows one
 * question at a time: with several, the plugin reads each by switching tabs with → (which selects nothing) and goes
 * back with ←, once per dialog.
 */

interface ToolDialog { kind: "tool"; title: string; body: string[]; question: string; options: { n: number; label: string }[] }
interface QuestionDialog { kind: "question"; single: boolean; tabs: string[]; question: string; options: { n: number; label: string; description?: string }[]; multi: boolean }
type Dialog = ToolDialog | QuestionDialog;

const OPTION = /^\s*(?:❯\s*)?(\d+)\.\s+(?:\[[ ✔x]\]\s+)?(.+?)\s*$/;
const RULE = /^[\s─━╌]{10,}$/;
/** The solid rule that starts the dialog; dashed ones (╌) frame a command inside it. */
const SOLID_RULE = /^\s*[─━]{10,}\s*$/;

/** The dialog at the bottom of the screen, if any. */
export function parseDialog(lines: readonly string[]): Dialog | null {
  let end = lines.length - 1;
  while (end >= 0 && !lines[end]!.trim()) end--;
  if (end < 0) return null;
  const footer = lines[end]!;
  if (!/esc to cancel/.test(footer)) return null;
  // The dialog starts after the last full-width rule above the footer.
  let start = end - 1;
  while (start >= 0 && !SOLID_RULE.test(lines[start]!)) start--;
  const block = lines.slice(start + 1, end);
  const askIndex = block.findIndex((line) => /^\s*Ask(\s·\s|\s{2,}|$)/.test(line));
  if (askIndex >= 0) {
    const single = /^\s*Ask\s·\s/.test(block[askIndex]!);
    // "Ask  Color ✔   Toppings   Submit": the question tabs, then Submit.
    const tabs = single ? [] : block[askIndex]!.trim().replace(/^Ask\s+/, "").split(/\s{2,}/).map((tab) => tab.replace(/\s*✔$/, "").trim())
      .filter((tab) => tab && tab !== "Submit");
    const rest = block.slice(askIndex + 1);
    const firstOption = rest.findIndex((line) => OPTION.test(line));
    if (firstOption < 1) return null;
    const question = rest.slice(0, firstOption).map((line) => line.trim()).filter(Boolean).join(" ");
    const options: QuestionDialog["options"] = [];
    for (const line of rest.slice(firstOption)) {
      const match = OPTION.exec(line);
      if (match) options.push({ n: Number(match[1]), label: match[2]! });
      else if (line.trim() && options.length && line.trim() !== "Next") {
        const last = options[options.length - 1]!;
        last.description = last.description ? `${last.description} ${line.trim()}` : line.trim();
      }
    }
    const multi = /space to toggle/.test(footer) || rest.some((line) => /^\s*(?:❯\s*)?\d+\.\s+\[[ ✔x]\]/.test(line));
    return { kind: "question", single, tabs, question, options, multi };
  }
  const firstOption = block.findIndex((line) => OPTION.test(line));
  if (firstOption < 1) return null;
  const options: ToolDialog["options"] = [];
  for (const line of block.slice(firstOption)) {
    const match = OPTION.exec(line);
    if (match) options.push({ n: Number(match[1]), label: match[2]! });
    else if (line.trim() && options.length) options[options.length - 1]!.label += ` ${line.trim()}`;
  }
  const head = block.slice(0, firstOption).filter((line) => line.trim() && !RULE.test(line));
  const question = head.pop()?.trim() ?? "";
  const title = head.shift()?.trim() ?? "Permission";
  // The dialog's one-space margin and the command box's "│ " go; indentation inside a command stays.
  const body = head.map((line) => line.replace(/^ ?(?:│ ?)?/, "").trimEnd()).filter((line) => line.trim());
  if (!options.some((option) => /^Yes\b/.test(option.label))) return null;
  return { kind: "tool", title, body, question, options };
}

// ---- per-agent state --------------------------------------------------------------------------------------------------

interface AgentState { seq: number; outcomes: DecisionRecord[]; lastKey: string | null; generation: number; tour?: { key: string; questions: PendingQuestionItem[] } }
const states = new Map<string, AgentState>();
const stateOf = (instanceId: string): AgentState => {
  let state = states.get(instanceId);
  if (!state) { state = { seq: 0, outcomes: [], lastKey: null, generation: 0 }; states.set(instanceId, state); }
  return state;
};
const MAX_OUTCOMES = 50;

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** Same dialog on screen keeps its id; a new dialog (even an identical one after the old one closed) gets a new one. */
function dialogId(state: AgentState, instanceId: string, key: string): string {
  if (state.lastKey !== key) { state.lastKey = key; state.generation++; }
  return `claude:${hash(instanceId)}:${state.generation}:${hash(key)}`;
}

interface Located { dialog: Dialog; pending: PendingDecision }

async function locate(target: ConfigTarget, pane: PaneControl, state: AgentState): Promise<Located | null> {
  const dialog = parseDialog(await readScreen(pane));
  if (!dialog) { state.lastKey = null; state.tour = undefined; return null; }
  const now = new Date().toISOString();
  if (dialog.kind === "tool") {
    const key = JSON.stringify(["tool", dialog.title, dialog.body, dialog.question, dialog.options.map((option) => option.label)]);
    const command = dialog.body.join("\n");
    return { dialog, pending: {
      id: dialogId(state, target.instanceId, key), kind: "tool", toolName: dialog.title, title: `${dialog.title}: ${dialog.question}`,
      ...(command ? { reason: command } : {}), createdAt: now,
    } };
  }
  // The session file is on this PC only.
  const itemOf = (index: number, page: QuestionDialog): PendingQuestionItem => {
    const options = page.options.filter((option) => !/^Type something/.test(option.label));
    return { id: String(index), question: page.question, ...(page.tabs[index] ? { header: page.tabs[index] } : {}), multi: page.multi,
      options: options.map((option) => ({ label: option.label, ...(option.description && option.description !== option.label ? { description: option.description } : {}) })) };
  };
  let questions: PendingQuestionItem[];
  if (dialog.single) questions = [itemOf(0, dialog)];
  else {
    // Several questions: read them once per dialog, starting from the first tab (the cursor's place when it opens).
    const tourKey = JSON.stringify([dialog.tabs, dialog.question]);
    if (state.tour?.key !== tourKey) {
      const read = await tour(pane, dialog);
      if (!read) return null;
      state.tour = { key: tourKey, questions: read.map((page, index) => itemOf(index, page)) };
    }
    questions = state.tour.questions;
  }
  const key = JSON.stringify(["ask", questions.map((item) => [item.question, item.options.map((option) => option.label)])]);
  return { dialog, pending: { id: dialogId(state, target.instanceId, key), kind: "question", toolName: "AskUserQuestion", questions, createdAt: now } };
}

/**
 * Each question of a several-question dialog, read by switching tabs with → and back with ← (no option is chosen).
 * Null when the dialog doesn't start on its first question or doesn't move as expected; it is then put back as found.
 */
async function tour(pane: PaneControl, first: QuestionDialog): Promise<QuestionDialog[] | null> {
  if (!first.tabs.length) return null;
  const pages: QuestionDialog[] = [first];
  let moved = 0;
  const back = async () => { if (moved) await sendKeys(pane, Array.from({ length: moved }, () => "left")); };
  for (let index = 1; index < first.tabs.length; index++) {
    const previous = pages[pages.length - 1]!;
    await sendKeys(pane, ["right"]);
    moved++;
    const page = await waitFor(async () => {
      const now = parseDialog(await readScreen(pane));
      return now?.kind === "question" && now.question !== previous.question ? now : undefined;
    }, 2000, pane.signal);
    if (!page) { await back(); return null; }
    pages.push(page);
  }
  await back();
  const home = await waitFor(async () => {
    const now = parseDialog(await readScreen(pane));
    return now?.kind === "question" && now.question === first.question ? true : undefined;
  }, 2000, pane.signal);
  return home ? pages : null;
}

function paneOf(target: ConfigTarget, signal?: AbortSignal): PaneControl | null {
  return target.pane ? { paneId: target.pane.paneId, request: target.pane.request, ...(signal ? { signal } : {}) } : null;
}

export async function snapshotClaudeApprovals(target: ConfigTarget, cursor: number | null, signal?: AbortSignal): Promise<ApprovalSnapshot> {
  const state = stateOf(target.instanceId);
  const pane = paneOf(target, signal);
  const located = pane ? await locate(target, pane, state) : null;
  const after = cursor ?? 0;
  const oldest = state.outcomes[0]?.seq;
  return {
    pending: located ? [located.pending] : [],
    outcomes: state.outcomes.filter((record) => record.seq > after),
    cursor: state.seq,
    lost: oldest !== undefined && after < oldest - 1,
  };
}

const CLOSE_MS = 8000;
const STEP_MS = 400;

function record(state: AgentState, id: string, kind: "tool" | "question", outcome: DecisionRecord["outcome"], answer?: QuestionAnswer[]): DecisionRecord {
  const entry: DecisionRecord = { seq: ++state.seq, id, kind, outcome, source: "paseo", ...(answer ? { answer } : {}), at: new Date().toISOString() };
  state.outcomes.push(entry);
  if (state.outcomes.length > MAX_OUTCOMES) state.outcomes.splice(0, state.outcomes.length - MAX_OUTCOMES);
  return entry;
}

export async function resolveClaudeApproval(target: ConfigTarget, id: string, decision: Decision, signal?: AbortSignal): Promise<ResolveResult> {
  const pane = paneOf(target, signal);
  if (!pane) return { type: "rejected", code: "unavailable", message: "This agent has no terminal to answer in" };
  const state = stateOf(target.instanceId);
  // The dialog must still be the one the card shows: otherwise nothing is pressed.
  const located = await locate(target, pane, state);
  if (!located || located.pending.id !== id) return { type: "rejected", code: "not_pending", message: "The agent no longer shows this request" };
  const { dialog, pending } = located;
  const closed = async () => (await waitFor(async () => {
    const now = parseDialog(await readScreen(pane));
    return now && (now.kind !== dialog.kind || now.question === dialog.question) ? undefined : true;
  }, CLOSE_MS, signal)) === true;

  if (decision.type === "chat") {
    await sendKeys(pane, ["esc"]);
    if (!(await closed())) return { type: "uncertain", message: "Claude Code still shows the dialog after Esc" };
    state.lastKey = null;
    return { type: "resolved", outcome: record(state, id, pending.kind, pending.kind === "tool" ? "denied" : "chat") };
  }

  if (dialog.kind === "tool") {
    if (decision.type !== "allow" && decision.type !== "deny") return { type: "rejected", code: "invalid_decision", message: "A permission takes Allow or Deny" };
    const option = decision.type === "allow"
      ? dialog.options.find((entry) => /^Yes$/.test(entry.label)) ?? dialog.options.find((entry) => /^Yes\b/.test(entry.label))
      : dialog.options.find((entry) => /^No\b/.test(entry.label));
    if (!option) return { type: "rejected", code: "invalid_decision", message: `Claude Code's dialog has no ${decision.type === "allow" ? "Yes" : "No"} choice` };
    await sendKeys(pane, [String(option.n)]);
    if (!(await closed())) return { type: "uncertain", message: "Claude Code still shows the dialog" };
    state.lastKey = null;
    return { type: "resolved", outcome: record(state, id, "tool", decision.type === "allow" ? "approved" : "denied") };
  }

  if (decision.type !== "answer" || pending.kind !== "question") return { type: "rejected", code: "invalid_decision", message: "A question takes answers" };
  const questions = pending.questions;
  const answers = questions.map((item) => decision.answers.find((answer) => answer.id === item.id) ?? { id: item.id, selectedOptions: [] });
  // Everything is checked before the first key.
  for (const [index, item] of questions.entries()) {
    const answer = answers[index]!;
    if (!item.multi && answer.selectedOptions.length + (answer.customInput ? 1 : 0) !== 1) {
      return { type: "rejected", code: "invalid_decision", message: `Pick one answer for "${item.question}"` };
    }
    if (answer.selectedOptions.some((label) => !item.options.some((option) => option.label === label))) {
      return { type: "rejected", code: "invalid_decision", message: `"${item.question}" has no such option` };
    }
    if (answer.customInput && (/[\r\n]/.test(answer.customInput) || answer.customInput.length > 2000)) {
      return { type: "rejected", code: "invalid_decision", message: "A typed answer must be one line" };
    }
    // Herdr doesn't forward typed text to other machines.
    if (answer.customInput && target.pane?.machine) {
      return { type: "rejected", code: "invalid_decision", message: "A typed answer for an agent on another machine can only be given in its terminal" };
    }
  }
  const page = (question: string) => waitFor(async () => {
    const now = parseDialog(await readScreen(pane));
    return now?.kind === "question" && now.question === question ? now : undefined;
  }, 3000, signal);
  for (const [index, item] of questions.entries()) {
    const answer = answers[index]!;
    const custom = item.options.length + 1;
    // Each key waits for its question on screen: Claude Code moves on after a short animation.
    if (!(await page(item.question))) return { type: "uncertain", message: `Claude Code did not show "${item.question}"` };
    if (item.multi) {
      for (const label of answer.selectedOptions) {
        const n = item.options.findIndex((option) => option.label === label) + 1;
        await sendKeys(pane, [String(n)]);
        const ticked = await waitFor(async () => (await readScreen(pane)).some((line) =>
          new RegExp(`^\\s*(?:❯\\s*)?${n}\\.\\s+\\[✔\\]`).test(line)) ? true : undefined, 2000, signal);
        if (!ticked) return { type: "uncertain", message: `Claude Code did not tick "${label}"` };
      }
      if (answer.customInput) await typeCustom(pane, custom, answer.customInput, false, signal);
      await sendKeys(pane, ["right"]);
    } else if (answer.customInput) {
      await typeCustom(pane, custom, answer.customInput, true, signal);
    } else {
      await sendKeys(pane, [String(item.options.findIndex((option) => option.label === answer.selectedOptions[0]) + 1)]);
    }
  }
  // Several questions (or a multiple-choice one) end on the Submit page.
  const submit = await waitFor(async () => {
    const lines = await readScreen(pane);
    if (lines.some((line) => /^\s*(?:❯\s*)?1\.\s+Submit answers/.test(line))) return "submit" as const;
    return parseDialog(lines)?.kind === "question" ? undefined : "closed" as const;
  }, 3000, signal);
  if (submit === "submit") await sendKeys(pane, ["1"]);
  if (!(await waitFor(async () => parseDialog(await readScreen(pane))?.kind === "question" ? undefined : true, CLOSE_MS, signal))) {
    return { type: "uncertain", message: "Claude Code still shows the questions" };
  }
  state.lastKey = null;
  return { type: "resolved", outcome: record(state, id, "question", "answered", answers) };
}

/** Pick "Type something else", type the text, and (single choice) submit it with Enter. */
async function typeCustom(pane: PaneControl, n: number, text: string, enter: boolean, signal?: AbortSignal): Promise<void> {
  await sendKeys(pane, [String(n)]);
  await sleep(STEP_MS, signal);
  await pane.request("pane.send_text", { pane_id: pane.paneId, text }, signal ? { signal } : {});
  await sleep(STEP_MS, signal);
  if (enter) await sendKeys(pane, ["enter"]);
}
