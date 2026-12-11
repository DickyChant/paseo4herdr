import { describe, expect, it } from "vitest";
import { parseDialog, resolveClaudeApproval, snapshotClaudeApprovals } from "../server/harness/agents/claude-approvals.js";
import type { ConfigTarget } from "../server/harness/types.js";

const RULE = "─".repeat(100);
const DASH = "╌".repeat(100);
const BASH_DIALOG = [
  "● Writing current date to the specified output file",
  "  ⎿  $ date > /tmp/out.txt",
  RULE,
  " Bash command",
  " Write current date to the specified output file",
  DASH,
  " │ date > /tmp/out.txt",
  DASH,
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and always allow access to",
  "      /tmp from this project",
  "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   4. No",
  " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
];
const ASK_DIALOG = [
  RULE,
  "  Ask  Color   Toppings   Submit",
  "  Which color?",
  "  ❯ 1. Red",
  "       warm",
  "    2. Blue",
  "       cool",
  "    3. Type something else",
  "  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel",
];
const SINGLE_ASK = [
  RULE,
  "  Ask · Pet",
  "  Which pet?",
  "  ❯ 1. Cat",
  "       Cat",
  "    2. Dog",
  "       Dog",
  "    3. Type something else",
  "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in VS Code · esc to cancel",
];
const TOPPINGS = [
  RULE,
  "  Ask  Color   Toppings   Submit",
  "  Which toppings?",
  "  ❯ 1. [ ] Cheese",
  "           Cheese",
  "    2. [ ] Olives",
  "           Olives",
  "    3. [ ] Type something else",
  "       Next",
  "  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel",
];
const tick = (lines: string[], ...n: number[]) => lines.map((line) => n.some((k) => new RegExp(`^\\s*(?:❯\\s*)?${k}\\.`).test(line)) ? line.replace("[ ]", "[✔]") : line);
const SUBMIT = [RULE, "  Ask  Color ✔   Toppings ✔   Submit", "  Color:     Blue", "  ❯ 1. Submit answers", "    2. Cancel",
  "  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel"];
const IDLE = [RULE, "❯ ", RULE, "  ⏸ manual mode on · ? for shortcuts"];

describe("parseDialog", () => {
  it("reads a permission dialog", () => {
    expect(parseDialog(BASH_DIALOG)).toEqual({
      kind: "tool", title: "Bash command", body: ["Write current date to the specified output file", "date > /tmp/out.txt"],
      question: "Do you want to proceed?",
      options: [
        { n: 1, label: "Yes" },
        { n: 2, label: "Yes, and always allow access to /tmp from this project" },
        { n: 3, label: "Yes, and switch to auto mode · auto mode handles these prompts for you" },
        { n: 4, label: "No" },
      ],
    });
  });
  it("reads a question dialog, single or one of several", () => {
    expect(parseDialog(ASK_DIALOG)).toMatchObject({ kind: "question", single: false, question: "Which color?", multi: false,
      options: [{ n: 1, label: "Red", description: "warm" }, { n: 2, label: "Blue", description: "cool" }, { n: 3, label: "Type something else" }] });
    expect(parseDialog(SINGLE_ASK)).toMatchObject({ kind: "question", single: true, question: "Which pet?" });
  });
  it("sees no dialog on an idle screen", () => {
    expect(parseDialog(IDLE)).toBeNull();
    expect(parseDialog([])).toBeNull();
  });
});

/** A fake pane: shows `screens[0]`, and each key press moves to the next screen (the last one stays). */
function fakePane(screens: string[][], options: { machine?: string } = {}) {
  const keys: string[] = [];
  const texts: string[] = [];
  let index = 0;
  let override: string[] | null = null;
  const request = async (method: string, params?: Record<string, unknown>) => {
    if (method === "pane.read") {
      const lines = override ?? screens[Math.min(index, screens.length - 1)]!;
      return { type: "pane_read", read: { pane_id: "p", source: "visible", text: lines.join("\n"), revision: 0, truncated: false } };
    }
    if (method === "pane.send_keys") { keys.push(...(params!.keys as string[])); index++; return {}; }
    if (method === "pane.send_text") { texts.push(params!.text as string); return {}; }
    throw new Error(`unexpected ${method}`);
  };
  const target: ConfigTarget = { pid: 1, ref: null, instanceId: `i-${Math.random()}`,
    pane: { paneId: "p", terminalId: "t", request, kind: "claude", ...(options.machine ? { machine: options.machine } : {}) } };
  return { target, keys, texts, show: (lines: string[] | null) => { override = lines; } };
}

describe("answering Claude Code's dialogs", () => {
  it("allows with the Yes number and denies with the No number", async () => {
    const allow = fakePane([BASH_DIALOG, IDLE]);
    const snap = await snapshotClaudeApprovals(allow.target, null);
    expect(snap.pending).toHaveLength(1);
    expect(snap.pending[0]).toMatchObject({ kind: "tool", toolName: "Bash command", reason: expect.stringContaining("date > /tmp/out.txt") });
    const result = await resolveClaudeApproval(allow.target, snap.pending[0]!.id, { type: "allow" });
    expect(result).toMatchObject({ type: "resolved", outcome: { outcome: "approved", source: "paseo" } });
    expect(allow.keys).toEqual(["1"]);

    const deny = fakePane([BASH_DIALOG, IDLE]);
    const id = (await snapshotClaudeApprovals(deny.target, null)).pending[0]!.id;
    expect(await resolveClaudeApproval(deny.target, id, { type: "deny" })).toMatchObject({ type: "resolved", outcome: { outcome: "denied" } });
    expect(deny.keys).toEqual(["4"]);
  });

  it("presses nothing when the dialog on screen is no longer the card's", async () => {
    const pane = fakePane([BASH_DIALOG]);
    const id = (await snapshotClaudeApprovals(pane.target, null)).pending[0]!.id;
    pane.show(SINGLE_ASK);
    expect(await resolveClaudeApproval(pane.target, id, { type: "allow" })).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(pane.keys).toEqual([]);
  });

  it("gives a new id to a new dialog after the old one closed", async () => {
    const pane = fakePane([BASH_DIALOG]);
    const first = (await snapshotClaudeApprovals(pane.target, null)).pending[0]!.id;
    expect((await snapshotClaudeApprovals(pane.target, null)).pending[0]!.id).toBe(first);
    pane.show(IDLE);
    expect((await snapshotClaudeApprovals(pane.target, null)).pending).toEqual([]);
    pane.show(null);
    expect((await snapshotClaudeApprovals(pane.target, null)).pending[0]!.id).not.toBe(first);
  });

  it("answers a single question on screen by its number, and a typed answer with Enter", async () => {
    const pick = fakePane([SINGLE_ASK, IDLE]);
    const snap = await snapshotClaudeApprovals(pick.target, null);
    expect(snap.pending[0]).toMatchObject({ kind: "question", questions: [{ question: "Which pet?", options: [{ label: "Cat" }, { label: "Dog" }], multi: false }] });
    const result = await resolveClaudeApproval(pick.target, snap.pending[0]!.id, { type: "answer", answers: [{ id: "0", selectedOptions: ["Dog"] }] });
    expect(result).toMatchObject({ type: "resolved", outcome: { outcome: "answered" } });
    expect(pick.keys).toEqual(["2"]);

    const typed = fakePane([SINGLE_ASK, SINGLE_ASK, IDLE]);
    const id = (await snapshotClaudeApprovals(typed.target, null)).pending[0]!.id;
    expect(await resolveClaudeApproval(typed.target, id, { type: "answer", answers: [{ id: "0", selectedOptions: [], customInput: "Parrot" }] }))
      .toMatchObject({ type: "resolved" });
    expect(typed.keys).toEqual(["3", "enter"]);
    expect(typed.texts).toEqual(["Parrot"]);
  });

  it("refuses a typed answer for an agent on another machine before pressing anything", async () => {
    const pane = fakePane([SINGLE_ASK], { machine: "m1" });
    const id = (await snapshotClaudeApprovals(pane.target, null)).pending[0]!.id;
    expect(await resolveClaudeApproval(pane.target, id, { type: "answer", answers: [{ id: "0", selectedOptions: [], customInput: "x" }] }))
      .toMatchObject({ type: "rejected", code: "invalid_decision" });
    expect(pane.keys).toEqual([]);
  });

  it("cancels with Esc for Chat instead", async () => {
    const pane = fakePane([SINGLE_ASK, IDLE]);
    const id = (await snapshotClaudeApprovals(pane.target, null)).pending[0]!.id;
    expect(await resolveClaudeApproval(pane.target, id, { type: "chat" })).toMatchObject({ type: "resolved", outcome: { outcome: "chat" } });
    expect(pane.keys).toEqual(["esc"]);
  });

  it("reads several questions by switching tabs and back, then answers them all and submits", async () => {
    // Screens after each key: → Toppings, ← Color | 2 → Toppings, 1, 2 (toggles), → Submit, 1 → closed.
    const pane = fakePane([ASK_DIALOG, TOPPINGS, ASK_DIALOG, TOPPINGS, tick(TOPPINGS, 1), tick(TOPPINGS, 1, 2), SUBMIT, IDLE]);
    const snap = await snapshotClaudeApprovals(pane.target, null);
    expect(pane.keys).toEqual(["right", "left"]);
    expect(snap.pending[0]).toMatchObject({ kind: "question", questions: [
      { id: "0", header: "Color", question: "Which color?", multi: false, options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cool" }] },
      { id: "1", header: "Toppings", question: "Which toppings?", multi: true, options: [{ label: "Cheese" }, { label: "Olives" }] },
    ] });
    const result = await resolveClaudeApproval(pane.target, snap.pending[0]!.id, { type: "answer", answers: [
      { id: "0", selectedOptions: ["Blue"] }, { id: "1", selectedOptions: ["Cheese", "Olives"] }] });
    expect(result).toMatchObject({ type: "resolved", outcome: { outcome: "answered" } });
    expect(pane.keys).toEqual(["right", "left", "2", "1", "2", "right", "1"]);
  });

  it("ends several questions on the Submit page", async () => {
    // Questions come from a session file in real use; here the single-question path stands in, then Submit shows.
    const pane = fakePane([SINGLE_ASK, SUBMIT, IDLE]);
    const id = (await snapshotClaudeApprovals(pane.target, null)).pending[0]!.id;
    expect(await resolveClaudeApproval(pane.target, id, { type: "answer", answers: [{ id: "0", selectedOptions: ["Cat"] }] })).toMatchObject({ type: "resolved" });
    expect(pane.keys).toEqual(["1", "1"]);
  });
});
