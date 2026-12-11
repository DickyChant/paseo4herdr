import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { HANDOFF_TARGETS, handoffTargetOf, herdrHandoffRpc, type HandoffTarget } from "../shared/handoff.js";

/**
 * Start a `target` agent in this chat's folder, told to read the conversation so far first. The old chat and its agent
 * stay as they are; the new chat appears in the same workspace.
 */
export async function continueIn(ctx: PluginAgentCommandContext, target: HandoffTarget): Promise<string> {
  const prepared = await ctx.rpc(herdrHandoffRpc, { agentId: ctx.agent.id, target });
  const to = HANDOFF_TARGETS[target];
  const agent = await ctx.paseo.agents.create({
    cwd: prepared.cwd,
    title: `${prepared.title} · ${to.label}`,
    config: { provider: `${to.provider}/${NATIVE_DEFAULT_MODEL}` },
    prompt: prepared.prompt,
  });
  return agent.id;
}

/** `/continue-in codex|claude|grok`; no argument picks the other of Claude Code and Codex. */
export async function continueInCommand(ctx: PluginAgentCommandContext & { args: string }): Promise<void> {
  const target = handoffTargetOf(ctx.args, ctx.agent.provider);
  if (!target) throw new Error("Say which agent: /continue-in codex, /continue-in claude or /continue-in grok");
  await continueIn(ctx, target);
}
