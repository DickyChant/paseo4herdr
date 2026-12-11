import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { attachmentDir } from "./attachments.js";
import { HANDOFF_SOURCES, HANDOFF_TARGETS, type HandoffTarget } from "../shared/handoff.js";

/** A timeline row as the daemon returns it; only the kinds used here are typed. */
export type HandoffItem =
  | { type: "user_message"; text: string }
  | { type: "assistant_message"; text: string }
  | { type: "todo"; items: { text: string; completed: boolean }[] }
  | { type: "error"; message: string }
  | { type: string };

/** Each message is cut to this, and the file keeps the newest messages that fit {@link MAX_CHARS}. */
const MAX_MESSAGE_CHARS = 6000;
const MAX_CHARS = 80_000;

const cut = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}\n[… shortened]` : text;

/** The earlier conversation as Markdown, oldest first; older messages are left out when it is too long. */
export function handoffBrief(items: readonly HandoffItem[], meta: { from: string; title: string; cwd: string }): { text: string; messages: number } {
  const blocks: string[] = [];
  let todo: string | null = null;
  for (const item of items) {
    if (item.type === "user_message" && "text" in item && item.text.trim()) blocks.push(`### Me\n\n${cut(item.text.trim(), MAX_MESSAGE_CHARS)}`);
    else if (item.type === "assistant_message" && "text" in item && item.text.trim()) blocks.push(`### ${meta.from}\n\n${cut(item.text.trim(), MAX_MESSAGE_CHARS)}`);
    else if (item.type === "error" && "message" in item) blocks.push(`### Error\n\n${cut(item.message, 1000)}`);
    else if (item.type === "todo" && "items" in item) todo = item.items.map((task) => `- [${task.completed ? "x" : " "}] ${task.text}`).join("\n");
  }
  const head = [
    `# Earlier conversation with ${meta.from}`,
    "",
    `Chat: ${meta.title}`,
    `Folder: ${meta.cwd}`,
    "",
    "Tool calls and their output are left out; check files and git for the current state.",
    "",
  ].join("\n");
  const tail = todo ? `\n\n## Task list at the end\n\n${todo}\n` : "\n";
  let budget = MAX_CHARS - head.length - tail.length;
  const kept: string[] = [];
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]!;
    if (block.length + 2 > budget) break;
    kept.unshift(block);
    budget -= block.length + 2;
  }
  const dropped = blocks.length - kept.length;
  const body = kept.length ? kept.join("\n\n") : "(No messages.)";
  return { text: `${head}${dropped ? `(${dropped} older messages left out.)\n\n` : ""}${body}${tail}`, messages: kept.length };
}

export function handoffPrompt(meta: { from: string; title: string; path: string }): string {
  return `I'm moving my ${meta.from} chat "${meta.title}" to you; it worked in this folder. `
    + `Read ${meta.path} first: it has our conversation so far. Don't redo finished work. `
    + "Then reply with a short summary of where things stand and what you would do next, and wait for my go-ahead.";
}

interface AgentLike { provider: string; cwd: string; title: string | null }
interface Deps {
  agent(agentId: string): Promise<AgentLike | null>;
  items(agentId: string): Promise<HandoffItem[]>;
  dir?: string;
  now?: () => number;
}

export async function prepareHandoff({ agentId, target }: { agentId: string; target: HandoffTarget }, deps: Deps) {
  const agent = await deps.agent(agentId);
  if (!agent) throw new Error("This chat could not be found");
  const from = HANDOFF_SOURCES[agent.provider];
  if (!from) throw new Error(agent.provider === "herdr-remote"
    ? "A chat with an agent on another machine can't be continued here; start the new agent on that machine"
    : "Only Herdr agents on this PC can be continued in another agent");
  if (HANDOFF_TARGETS[target].provider === agent.provider) throw new Error(`This chat is already ${HANDOFF_TARGETS[target].label}`);
  const title = agent.title?.trim() || `${from} chat`;
  const brief = handoffBrief(await deps.items(agentId), { from, title, cwd: agent.cwd });
  const dir = deps.dir ?? attachmentDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `handoff-${(deps.now ?? Date.now)()}-${randomUUID().slice(0, 8)}.md`);
  await writeFile(path, brief.text, { mode: 0o600, flag: "wx" });
  return { cwd: agent.cwd, title, path, messages: brief.messages, prompt: handoffPrompt({ from, title, path }) };
}
