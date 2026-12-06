import { describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/herdr/schema.js";
import type { HerdrRequestFn } from "../server/harness/types.js";
import { claudeAdapter, codexAdapter, cursorAdapter, dshAdapter } from "../server/harness/agents/adapter.js";
import { claimPrompt } from "../server/harness/agents/prompts.js";

const agentOf = (kind: string): AgentInfo => ({
  terminal_id: "t1", pane_id: "pane-1", agent: kind, name: null, agent_status: "idle", agent_session: null,
  workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
  launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0 });

function herdr(kind: string, failKeys = false) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const request: HerdrRequestFn = async (method, params = {}) => {
    calls.push({ method, params });
    if (method === "pane.send_keys" && failKeys) throw new Error("socket closed");
    if (method === "agent.prompt") return { type: "agent_prompted", agent: agentOf(kind) };
    return {};
  };
  return { calls, request };
}

const target = (kind: string) => ({ paneId: "pane-1", terminalId: "t1", agentKind: kind, pid: 1, ref: null, instanceId: "1@start" });

describe("transcript agent prompts", () => {
  it.each([["claude", claudeAdapter], ["codex", codexAdapter], ["cursor", cursorAdapter]] as const)(
    "%s: empties the input line, then sends the prompt through agent.prompt", async (kind, adapter) => {
      const { calls, request } = herdr(kind);
      const delivery = await adapter.submitPrompt(target(kind), "do it", { signal: new AbortController().signal, request, clientMessageId: "c1" } as never);
      expect(delivery).toEqual({ type: "accepted" });
      expect(calls.map((call) => call.method)).toEqual(["pane.send_keys", "agent.prompt"]);
      expect(calls[0]!.params).toEqual({ pane_id: "pane-1", keys: Array(16).fill("ctrl+u") });
      expect(calls[1]!.params).toEqual({ target: "pane-1", text: "do it" });
      // The agent's echo of the prompt takes Paseo's clientMessageId.
      expect(claimPrompt(request, "t1", "do it")).toBe("c1");
    });

  it("DSH: sends the prompt without clearing keys (not verified for its TUI)", async () => {
    const { calls, request } = herdr("dsh-tui");
    await dshAdapter.submitPrompt(target("dsh-tui"), "hi", { signal: new AbortController().signal, request, clientMessageId: "c2" } as never);
    expect(calls.map((call) => call.method)).toEqual(["agent.prompt"]);
  });

  it("refuses the prompt, sending nothing else, when the input cannot be cleared", async () => {
    const { calls, request } = herdr("cursor", true);
    const delivery = await cursorAdapter.submitPrompt(target("cursor"), "do it", { signal: new AbortController().signal, request, clientMessageId: "c3" } as never);
    expect(delivery).toMatchObject({ type: "rejected", message: expect.stringContaining("Could not clear Cursor's input line") });
    expect(calls.map((call) => call.method)).toEqual(["pane.send_keys"]);
    expect(claimPrompt(request, "t1", "do it")).toBeUndefined();
  });
});
