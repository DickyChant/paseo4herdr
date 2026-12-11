import { describe, expect, it } from "vitest";
import { claudeContextWindow, claudeUsage, mapClaudeRecord } from "../server/harness/agents/claude.js";
import { codexUsage, mapCodexRecord } from "../server/harness/agents/codex.js";
import { TimelineBuilder } from "../server/harness/agents/timeline.js";

describe("context usage from the agents' own records", () => {
  it("knows the Claude context windows", () => {
    expect(claudeContextWindow("claude-opus-5-5")).toBe(1_000_000);
    expect(claudeContextWindow("claude-fable-5-2")).toBe(1_000_000);
    expect(claudeContextWindow("claude-haiku-5-5")).toBe(1_000_000);
    expect(claudeContextWindow("claude-sonnet-4-6")).toBe(1_000_000);
    expect(claudeContextWindow("claude-haiku-4-5")).toBe(200_000);
    expect(claudeContextWindow("something-else")).toBeUndefined();
    expect(claudeContextWindow(undefined)).toBeUndefined();
  });

  it("counts every input token of Claude's latest call as context used", () => {
    expect(claudeUsage({ input_tokens: 2, cache_creation_input_tokens: 12074, cache_read_input_tokens: 26657, output_tokens: 170 }, "claude-opus-5-5"))
      .toEqual({ inputTokens: 38733, cachedInputTokens: 26657, outputTokens: 170, contextWindowUsedTokens: 38733, contextWindowMaxTokens: 1_000_000 });
    expect(claudeUsage({ input_tokens: 0, output_tokens: 0 }, "claude-opus-5-5")).toBeUndefined();
    expect(claudeUsage(undefined, "claude-opus-5-5")).toBeUndefined();
    expect(claudeUsage({ input_tokens: 10 }, "mystery")).toEqual({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 0, contextWindowUsedTokens: 10 });
  });

  it("records the latest main-chain Claude call, not a sidechain or a synthetic one", () => {
    const builder = new TimelineBuilder("t");
    const assistant = (uuid: string, usage: object, extra: object = {}) => mapClaudeRecord(builder,
      { type: "assistant", uuid, ...extra, message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "x" }], usage } }, uuid);
    assistant("a", { input_tokens: 5, cache_read_input_tokens: 1000, output_tokens: 3 });
    assistant("s", { input_tokens: 999_999 }, { isSidechain: true });
    mapClaudeRecord(builder, { type: "assistant", uuid: "z", message: { role: "assistant", model: "<synthetic>", content: "x", usage: { input_tokens: 0 } } }, "z");
    expect(builder.build().settings?.usage).toMatchObject({ contextWindowUsedTokens: 1005, contextWindowMaxTokens: 1_000_000 });
  });

  it("reads Codex's token_count event with its window", () => {
    const info = { last_token_usage: { input_tokens: 15691, cached_input_tokens: 15488, output_tokens: 124, total_tokens: 15815 }, model_context_window: 258400 };
    expect(codexUsage(info)).toEqual({ inputTokens: 15691, cachedInputTokens: 15488, outputTokens: 124, contextWindowUsedTokens: 15815, contextWindowMaxTokens: 258400 });
    expect(codexUsage({})).toBeUndefined();
    expect(codexUsage(null)).toBeUndefined();
    const builder = new TimelineBuilder("t");
    mapCodexRecord(builder, { type: "event_msg", payload: { type: "token_count", info } }, "1");
    mapCodexRecord(builder, { type: "event_msg", payload: { type: "token_count", info: null } }, "2");
    expect(builder.build().settings?.usage?.contextWindowUsedTokens).toBe(15815);
    expect(builder.build().items).toEqual([]);
  });
});
