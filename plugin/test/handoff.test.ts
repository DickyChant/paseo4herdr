import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { handoffBrief, prepareHandoff, type HandoffItem } from "../server/handoff.js";
import { handoffTargetOf } from "../shared/handoff.js";

const meta = { from: "Claude Code", title: "Fix tests", cwd: "/work" };

describe("handoffTargetOf", () => {
  it("picks the other of Claude Code and Codex with no argument", () => {
    expect(handoffTargetOf("", "herdr-claude")).toBe("codex");
    expect(handoffTargetOf("  ", "herdr-codex")).toBe("claude");
    expect(handoffTargetOf("", "herdr-grok")).toBe("codex");
  });
  it("reads a named target and refuses others", () => {
    expect(handoffTargetOf("Claude please", "herdr-codex")).toBe("claude");
    expect(handoffTargetOf("grok", "herdr-codex")).toBe("grok");
    expect(handoffTargetOf("gemini", "herdr-codex")).toBeNull();
  });
});

describe("handoffBrief", () => {
  it("keeps messages, errors and the last task list, and leaves out tools and reasoning", () => {
    const items: HandoffItem[] = [
      { type: "user_message", text: "Fix the tests" },
      { type: "reasoning", text: "secret thoughts" } as HandoffItem,
      { type: "tool_call" } as HandoffItem,
      { type: "assistant_message", text: "Two fail in parser.ts" },
      { type: "error", message: "Interrupted" },
      { type: "todo", items: [{ text: "parser", completed: true }, { text: "docs", completed: false }] },
    ];
    const { text, messages } = handoffBrief(items, meta);
    expect(messages).toBe(3);
    expect(text).toContain("### Me\n\nFix the tests");
    expect(text).toContain("### Claude Code\n\nTwo fail in parser.ts");
    expect(text).toContain("### Error\n\nInterrupted");
    expect(text).toContain("- [x] parser\n- [ ] docs");
    expect(text).toContain("Folder: /work");
    expect(text).not.toContain("secret thoughts");
  });
  it("drops the oldest messages when too long, and shortens a long one", () => {
    const items: HandoffItem[] = Array.from({ length: 40 }, (_, index) => ({ type: "user_message", text: `${index}:${"x".repeat(5000)}` }));
    const { text, messages } = handoffBrief(items, meta);
    expect(messages).toBeLessThan(40);
    expect(text).toContain(`${40 - messages} older messages left out`);
    expect(text).toContain("39:");
    expect(text).not.toContain("\n0:");
    expect(handoffBrief([{ type: "assistant_message", text: "y".repeat(9000) }], meta).text).toContain("[… shortened]");
  });
});

describe("prepareHandoff", () => {
  const deps = (provider: string, dir: string) => ({
    agent: async () => ({ provider, cwd: "/work", title: "Fix tests" }),
    items: async (): Promise<HandoffItem[]> => [{ type: "user_message", text: "hello" }],
    dir,
    now: () => 1,
  });
  it("writes a private file and a prompt naming it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "handoff-"));
    const result = await prepareHandoff({ agentId: "a", target: "codex" }, deps("herdr-claude", dir));
    expect(result.cwd).toBe("/work");
    expect(result.path.startsWith(join(dir, "handoff-1-"))).toBe(true);
    expect(result.prompt).toContain(result.path);
    expect(result.prompt).toContain('Claude Code chat "Fix tests"');
    expect(await readFile(result.path, "utf8")).toContain("hello");
    expect((await stat(result.path)).mode & 0o777).toBe(0o600);
  });
  it("refuses a remote chat, a non-Herdr chat and the same agent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "handoff-"));
    await expect(prepareHandoff({ agentId: "a", target: "codex" }, deps("herdr-remote", dir))).rejects.toThrow(/another machine/);
    await expect(prepareHandoff({ agentId: "a", target: "codex" }, deps("claude", dir))).rejects.toThrow(/Only Herdr agents/);
    await expect(prepareHandoff({ agentId: "a", target: "codex" }, deps("herdr-codex", dir))).rejects.toThrow(/already Codex/);
  });
});
