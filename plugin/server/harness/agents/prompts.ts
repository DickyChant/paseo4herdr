import type { HerdrRequestFn } from "../types.js";
import { promptMatchText } from "../../attachments.js";

/**
 * Prompts Paseo sent to a pane, waiting for the agent to write them to its transcript. The first new transcript user row
 * with the same text takes the prompt's `clientMessageId`, so Paseo shows one user message instead of its own plus the
 * agent's echo. Keyed by the session's pinned Herdr request function, then terminal (as the generic prompt ledger), and
 * held in memory only. Entries expire after {@link TTL_MS}.
 */
const TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 20;

interface Expected { text: string; clientMessageId: string; at: number }

const ledgers = new WeakMap<HerdrRequestFn, Map<string, Expected[]>>();

/** Whitespace-insensitive comparison without attachment lines: agents trim, normalise line endings and turn picture paths into picture blocks. */
const normal = promptMatchText;

function entries(request: HerdrRequestFn, terminalId: string): Expected[] {
  let byTerminal = ledgers.get(request);
  if (!byTerminal) { byTerminal = new Map(); ledgers.set(request, byTerminal); }
  let list = byTerminal.get(terminalId);
  if (!list) { list = []; byTerminal.set(terminalId, list); }
  return list;
}

function prune(list: Expected[], now: number): void {
  for (let index = list.length - 1; index >= 0; index--) if (now - list[index]!.at > TTL_MS) list.splice(index, 1);
  if (list.length > MAX_ENTRIES) list.splice(0, list.length - MAX_ENTRIES);
}

/** Record a prompt about to be sent; returns a function that withdraws it (a definite refusal). */
export function expectPrompt(request: HerdrRequestFn, terminalId: string, text: string, clientMessageId: string | undefined, now = Date.now()): () => void {
  if (!clientMessageId || !normal(text)) return () => {};
  const list = entries(request, terminalId);
  prune(list, now);
  const entry: Expected = { text: normal(text), clientMessageId, at: now };
  list.push(entry);
  return () => {
    const index = list.indexOf(entry);
    if (index >= 0) list.splice(index, 1);
  };
}

/** The `clientMessageId` of the oldest waiting prompt with this text, consumed; undefined when none waits. */
export function claimPrompt(request: HerdrRequestFn, terminalId: string, text: string, now = Date.now()): string | undefined {
  const list = ledgers.get(request)?.get(terminalId);
  if (!list?.length) return undefined;
  prune(list, now);
  const wanted = normal(text);
  const index = list.findIndex((entry) => entry.text === wanted);
  if (index < 0) return undefined;
  return list.splice(index, 1)[0]!.clientMessageId;
}
