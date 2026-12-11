import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * "Continue in Codex / Claude Code / Grok": a chat can't change its agent (the conversation lives in the agent's own
 * history), so a new agent of the other kind starts in the same folder and is told to read the earlier conversation,
 * which the daemon writes to a file first.
 */
export const HANDOFF_TARGETS = {
  codex: { provider: "herdr-codex", label: "Codex" },
  claude: { provider: "herdr-claude", label: "Claude Code" },
  grok: { provider: "herdr-grok", label: "Grok" },
} as const;
export type HandoffTarget = keyof typeof HANDOFF_TARGETS;

/** Agents on this PC: a remote chat's folder is a stand-in, so it can't be continued here. */
export const HANDOFF_SOURCES: Record<string, string> = {
  "herdr-claude": "Claude Code",
  "herdr-codex": "Codex",
  "herdr-grok": "Grok",
  "herdr-pi": "Pi",
  "herdr-cursor": "Cursor",
  "herdr-dsh": "DSH",
  "herdr-generic": "agent",
};

/** The word after `/continue-in`: a target name, or empty for "the other one" of Claude Code and Codex. */
export function handoffTargetOf(args: string, fromProvider: string): HandoffTarget | null {
  const word = args.trim().toLowerCase().split(/\s+/)[0] ?? "";
  if (!word) return fromProvider === "herdr-codex" ? "claude" : "codex";
  if (/^(codex|gpt|openai)$/.test(word)) return "codex";
  if (/^(claude|claude-code|cc)$/.test(word)) return "claude";
  if (/^grok$/.test(word)) return "grok";
  return null;
}

export const herdrHandoffRpc = defineRpc({
  name: "herdr.handoff.prepare",
  input: z.object({ agentId: z.string(), target: z.enum(["codex", "claude", "grok"]) }),
  output: z.object({ cwd: z.string(), title: z.string(), prompt: z.string(), path: z.string(), messages: z.number().int() }),
});
