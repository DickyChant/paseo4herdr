import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mapClaudeRecord } from "../server/harness/agents/claude.js";
import {
  claudeBanner, claudeConfig, claudeFooterMode, claudeLaunchArgs, claudeModelId, claudeSettingsReply, configureClaude,
} from "../server/harness/agents/claude-settings.js";
import { codexModeOf, mapCodexRecord } from "../server/harness/agents/codex.js";
import { codexConfig, codexFooter, codexLaunchArgs, configureCodex } from "../server/harness/agents/codex-settings.js";
import { configureGrok, grokFooter, grokLaunchArgs, grokNames, onlyDefaultsChanged, parseGrokModels, setGrokModels } from "../server/harness/agents/grok-settings.js";
import { grokAdapter } from "../server/harness/agents/grok-adapter.js";
import { remoteAdapter } from "../server/harness/remote/adapter.js";
import { claudeAdapter, codexAdapter, cursorAdapter } from "../server/harness/agents/adapter.js";
import { TimelineBuilder } from "../server/harness/agents/timeline.js";
import { ModelCache } from "../server/config.js";
import { capabilitiesFor } from "../server/session.js";
import type { ConfigContext, ConfigTarget, TranscriptSnapshot } from "../server/harness/types.js";

const base = { cwd: "/w", env: {}, mcpServers: {}, settings: {}, persist: true };
let home: string;
const saved = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agent-settings-"));
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  process.env.CODEX_HOME = join(home, "codex");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const [key, value] of [["CLAUDE_CONFIG_DIR", saved.claude], ["CODEX_HOME", saved.codex]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
function writeClaudeSettings(value: unknown) {
  const dir = join(home, "claude");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify(value));
}
function writeCodexHome() {
  const dir = join(home, "codex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-a", display_name: "GPT-A", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }], default_reasoning_level: "low", visibility: "list" },
    { slug: "gpt-a-mini", display_name: "GPT-A-Mini", supported_reasoning_levels: [{ effort: "medium" }], default_reasoning_level: "medium", visibility: "list" },
    { slug: "hidden", display_name: "Hidden", supported_reasoning_levels: [], visibility: "hide" },
  ] }));
  writeFileSync(join(dir, "config.toml"), `model = "gpt-a"\nmodel_reasoning_effort = "high"\n\n[projects."/x"]\nmodel = "other"\n`);
}

/** A pane whose screen is a function of the keys and text sent to it. */
class FakePane {
  sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  screen: string[] = [];
  onText: (text: string) => void = () => {};
  onKey: (key: string) => void = () => {};
  private typed = "";
  request = async (method: string, params: Record<string, unknown> = {}) => {
    this.sent.push({ method, params });
    if (method === "pane.read") return { type: "pane_read", read: { pane_id: "p", text: this.screen.join("\n") } };
    if (method === "pane.send_text") this.typed += String(params.text);
    if (method === "agent.prompt") this.onText(String(params.text));
    if (method === "pane.send_keys") {
      for (const key of params.keys as string[]) {
        if (key === "ctrl+u") this.typed = "";
        else if (key === "enter") { const text = this.typed; this.typed = ""; this.onText(text); }
        else this.onKey(key);
      }
    }
    return {};
  };
  get typedCommands() { return this.sent.filter((entry) => entry.method === "agent.prompt").map((entry) => entry.params.text); }
}
const target = (pane: FakePane): ConfigTarget => ({ pid: 1, ref: null, instanceId: "i", pane: { paneId: "p", terminalId: "t", request: pane.request } });
function snapshots(initial: Partial<TranscriptSnapshot>) {
  let current = { ...initial } as TranscriptSnapshot;
  const ctx: ConfigContext = { snapshot: async () => current };
  return { ctx, set: (next: Partial<TranscriptSnapshot>) => { current = { ...current, ...next }; } };
}

describe("Claude Code settings", () => {
  it("maps aliases, display names and full ids to full ids", () => {
    expect(claudeModelId("opus")).toBe("claude-opus-5-5");
    expect(claudeModelId("Fable 5.2")).toBe("claude-fable-5-2");
    expect(claudeModelId("`Sonnet 5.5`")).toBe("claude-sonnet-5-5");
    expect(claudeModelId("Opus 6")).toBe("claude-opus-6");
    expect(claudeModelId("claude-haiku-5-5")).toBe("claude-haiku-5-5");
  });

  it("reads /model and /effort replies, and the footer's permission mode", () => {
    expect(claudeSettingsReply("<local-command-stdout>Set model to `Opus 5.5` and saved as your default for new sessions</local-command-stdout>")).toEqual({ model: "claude-opus-5-5" });
    expect(claudeSettingsReply("<local-command-stdout>Set effort level to xhigh (saved as your default for new sessions): Deeper</local-command-stdout>")).toEqual({ thinkingLevel: "xhigh" });
    expect(claudeFooterMode(["❯", "───", "  ⏸ plan mode on (shift+tab to cycle) · ← for agents"])).toBe("plan");
    expect(claudeFooterMode(["  ⏵⏵ accept edits on (shift+tab to cycle)"])).toBe("acceptEdits");
    expect(claudeFooterMode(["  ⏸ manual mode on · ? for shortcuts"])).toBe("manual");
    expect(claudeFooterMode(["  ⏵⏵ auto mode on (shift+tab to cycle)"])).toBe("auto");
    expect(claudeFooterMode(["nothing here"])).toBeUndefined();
    expect(claudeBanner([" ▐▛███▛█   Claude Code v2.1.345", "▝▜██████▀  Haiku 5.5 with low effort · Claude Ultra", " ▝▝   ▝▝   ~/x"]))
      .toEqual({ model: "claude-haiku-5-5", thinkingLevel: "low" });
    expect(claudeBanner(["▝▜██████▀  Opus 5.5 · Claude Pro"])).toEqual({ model: "claude-opus-5-5" });
    expect(claudeBanner(["Opus 5.5 with low effort · typed by someone"])).toBeUndefined();
  });

  it("starts a new agent with --model, --effort and --permission-mode", () => {
    expect(claudeLaunchArgs({ ...base, model: "claude-opus-5-5", thinkingOption: "high", mode: "plan" }))
      .toEqual(["--model", "claude-opus-5-5", "--effort", "high", "--permission-mode", "plan"]);
    expect(claudeLaunchArgs({ ...base, thinkingOption: "off", mode: "nonsense" })).toEqual([]);
    expect(() => claudeLaunchArgs({ ...base, model: "opus; rm -rf ~" })).toThrow(/Unknown model/);
    expect(() => codexLaunchArgs({ ...base, model: "$(id)" })).toThrow(/Unknown model/);
  });

  it("lists the models with effort levels and no Off, marking the saved default", () => {
    writeClaudeSettings({ model: "fable", modelSettings: { "claude-fable-5-2": { effortLevel: "xhigh" } } });
    const config = claudeConfig({ model: "claude-new-9" });
    expect(config.models.map((model) => model.id)).toEqual(["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-new-9"]);
    expect(config.models[0]).toMatchObject({ noOff: true, defaultThinkingLevel: "xhigh", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] });
    expect(claudeConfig({}).model).toBe("claude-fable-5-2");
    expect(claudeConfig({}).thinkingLevel).toBe("xhigh");
    const catalog = (() => { const cache = new ModelCache(); cache.update(claudeConfig({})); return cache.catalog(); })();
    expect(catalog.models[0]!.thinkingOptions!.map((option) => option.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(catalog.models[0]!.isDefault).toBe(true);
    expect(catalog.modes.map((mode) => mode.id)).toContain("plan");
    expect(catalog.modes.find((mode) => mode.id === "bypassPermissions")?.isUnattended).toBe(true);
    expect(catalog.defaultMode).toBe("manual");
  });

  it("records model, effort and mode from the session file", () => {
    const builder = new TimelineBuilder("t");
    mapClaudeRecord(builder, { type: "permission-mode", permissionMode: "default" }, "1");
    mapClaudeRecord(builder, { type: "assistant", uuid: "a", effort: "medium", message: { role: "assistant", model: "claude-fable-5-2", content: [{ type: "text", text: "hi" }] } }, "2");
    expect(builder.build().settings).toEqual({ mode: "manual", model: "claude-fable-5-2", thinkingLevel: "medium" });
    mapClaudeRecord(builder, { type: "user", uuid: "u", message: { role: "user", content: "<local-command-stdout>Set model to `Opus 5.5` and saved as your default for new sessions</local-command-stdout>" } }, "3");
    mapClaudeRecord(builder, { type: "assistant", uuid: "e", message: { role: "assistant", model: "<synthetic>", content: "x" } }, "4");
    expect(builder.build().settings?.model).toBe("claude-opus-5-5");
    // A prompt that merely quotes the reply is not one.
    mapClaudeRecord(builder, { type: "user", uuid: "q", message: { role: "user", content: "Set model to `Haiku 5.5` please" } }, "5");
    expect(builder.build().settings?.model).toBe("claude-opus-5-5");
  });

  it("switches model and effort by typing, confirms from the session file, and puts the saved defaults back", async () => {
    writeClaudeSettings({ model: "fable", modelSettings: { "claude-fable-5-2": { effortLevel: "xhigh" } }, tui: "fullscreen" });
    const pane = new FakePane();
    pane.screen = ["  ⏸ manual mode on · ? for shortcuts"];
    const { ctx, set } = snapshots({ model: "claude-fable-5-2", thinkingLevel: "xhigh" });
    pane.onText = (text) => {
      const settings = JSON.parse(readFileSync(join(home, "claude", "settings.json"), "utf8"));
      if (text === "/model claude-opus-5-5") { set({ model: "claude-opus-5-5" }); settings.model = "opus"; }
      if (text === "/effort low") { set({ thinkingLevel: "low" }); settings.modelSettings["claude-opus-5-5"] = { effortLevel: "low" }; }
      writeFileSync(join(home, "claude", "settings.json"), JSON.stringify(settings));
    };
    const result = await configureClaude(target(pane), { model: "opus", thinkingLevel: "low" }, undefined, ctx);
    expect(pane.typedCommands).toEqual(["/model claude-opus-5-5", "/effort low"]);
    expect(result).toMatchObject({ type: "configured", config: { model: "claude-opus-5-5", thinkingLevel: "low", mode: "manual" } });
    expect(JSON.parse(readFileSync(join(home, "claude", "settings.json"), "utf8")))
      .toEqual({ model: "fable", modelSettings: { "claude-fable-5-2": { effortLevel: "xhigh" } }, tui: "fullscreen" });
  });

  it("refuses an unknown effort or mode before typing anything, and reports an unconfirmed switch as uncertain", async () => {
    const pane = new FakePane();
    const { ctx } = snapshots({ model: "claude-fable-5-2" });
    expect(await configureClaude(target(pane), { thinkingLevel: "off" }, undefined, ctx)).toMatchObject({ type: "rejected", code: "invalid_thinking" });
    expect(await configureClaude(target(pane), { mode: "yolo" }, undefined, ctx)).toMatchObject({ type: "rejected", code: "invalid_mode" });
    expect(pane.sent).toEqual([]);
  }, 15000);

  it("cycles Shift+Tab until the footer shows the mode, and refuses one outside the cycle", async () => {
    const cycle = ["plan", "auto", "manual", "acceptEdits"];
    const footer: Record<string, string> = { plan: "⏸ plan mode on", auto: "⏵⏵ auto mode on", manual: "⏸ manual mode on", acceptEdits: "⏵⏵ accept edits on" };
    const pane = new FakePane();
    let at = 0;
    pane.screen = [footer[cycle[at]!]!];
    pane.onKey = (key) => { if (key === "shift+tab") { at = (at + 1) % cycle.length; pane.screen = [footer[cycle[at]!]!]; } };
    const { ctx } = snapshots({});
    expect(await configureClaude(target(pane), { mode: "manual" }, undefined, ctx)).toMatchObject({ type: "configured", config: { mode: "manual" } });
    expect(pane.sent.filter((entry) => entry.method === "pane.send_keys").length).toBe(2);
    expect(await configureClaude(target(pane), { mode: "bypassPermissions" }, undefined, ctx)).toMatchObject({ type: "rejected", code: "mode_unavailable" });
    expect(cycle[at]).toBe("manual");
  });
});

describe("Codex settings", () => {
  it("reads model and effort from the footer", () => {
    const models = [{ slug: "gpt-a", label: "GPT-A" }, { slug: "gpt-a-mini", label: "GPT-A-Mini" }];
    expect(codexFooter(["› Ask Codex", "  GPT-A-Mini medium · /work", "  ? for shortcuts"], models)).toEqual({ model: "gpt-a-mini", thinkingLevel: "medium" });
    expect(codexFooter(["  GPT-A · /work"], models)).toEqual({ model: "gpt-a", thinkingLevel: null });
    expect(codexFooter(["  Something else"], models)).toBeUndefined();
  });

  it("reads the permission mode of a turn", () => {
    expect(codexModeOf({ sandbox_policy: { type: "read-only" } })).toBe("read-only");
    expect(codexModeOf({ sandbox_policy: { type: "danger-full-access" }, approvals_reviewer: "user" })).toBe("full-access");
    expect(codexModeOf({ sandbox_policy: { type: "workspace-write" }, approvals_reviewer: "user" })).toBe("ask");
    expect(codexModeOf({ sandbox_policy: { type: "workspace-write" }, approvals_reviewer: "auto_review" })).toBe("approve-for-me");
    const builder = new TimelineBuilder("t");
    mapCodexRecord(builder, { type: "turn_context", payload: { model: "gpt-a", effort: "high", sandbox_policy: { type: "read-only" } } }, "1");
    expect(builder.build().settings).toEqual({ model: "gpt-a", thinkingLevel: "high", mode: "read-only" });
  });

  it("starts a new agent with its model, effort and permissions", () => {
    expect(codexLaunchArgs({ ...base, model: "gpt-a", thinkingOption: "high", mode: "full-access" }))
      .toEqual(["-m", "gpt-a", "-c", 'model_reasoning_effort="high"', "-s", "danger-full-access", "-a", "never"]);
    expect(codexLaunchArgs({ ...base, mode: "approve-for-me" })).toEqual(["--approve-for-me"]);
  });

  it("lists the listed models with their levels and the configured default", () => {
    writeCodexHome();
    const config = codexConfig({});
    expect(config.models.map((model) => model.id)).toEqual(["gpt-a", "gpt-a-mini"]);
    expect(config.model).toBe("gpt-a");
    expect(config.thinkingLevel).toBe("high");
    expect(config.models[0]).toMatchObject({ thinkingLevels: ["low", "high"], defaultThinkingLevel: "high", noOff: true });
    expect(config.modes!.map((mode) => mode.id)).toEqual(["read-only", "ask", "approve-for-me", "full-access"]);
  });

  it("switches model and effort with /model --reasoning and confirms from the footer", async () => {
    writeCodexHome();
    const pane = new FakePane();
    pane.screen = ["  GPT-A high · /work"];
    pane.onText = (text) => { if (text === "/model gpt-a-mini --reasoning=medium") pane.screen = ["  GPT-A-Mini medium · /work"]; };
    const result = await configureCodex(target(pane), { model: "gpt-a-mini", thinkingLevel: "medium" }, undefined, snapshots({}).ctx);
    expect(result).toMatchObject({ type: "configured", config: { model: "gpt-a-mini", thinkingLevel: "medium" } });
    expect(await configureCodex(target(pane), { thinkingLevel: "ultra" }, undefined, snapshots({}).ctx)).toMatchObject({ type: "rejected", code: "invalid_thinking" });
    expect(await configureCodex(target(pane), { model: "nope" }, undefined, snapshots({}).ctx)).toMatchObject({ type: "rejected", code: "invalid_model" });
  });

  it("picks a permission entry by number and answers Full Access's warning", async () => {
    writeCodexHome();
    const pane = new FakePane();
    const idle = ["• Permission selection requested: Full Access", "  GPT-A high · /work"];
    pane.screen = idle;
    const menu = ["  Update Model Permissions", "› 1. Ask for approval (current)  Read and edit", "  2. Approve for me              Only ask",
      "  3. Full Access                 Use with caution", "  4. Read Only                   Read workspace files"];
    pane.onText = (text) => { if (text === "/permissions") pane.screen = [...idle, ...menu]; };
    pane.onKey = (key) => {
      if (key === "3") pane.screen = ["  › 1. Yes, continue anyway  Apply full access for this session", "    2. Cancel"];
      if (key === "1") pane.screen = [...idle, "• Permission selection requested: Full Access", "  GPT-A high · /work"];
    };
    const result = await configureCodex(target(pane), { mode: "full-access" }, undefined, snapshots({}).ctx);
    expect(result).toMatchObject({ type: "configured", config: { mode: "full-access" } });
    expect(pane.sent.filter((entry) => entry.method === "pane.send_keys").flatMap((entry) => entry.params.keys as string[]).filter((key) => key !== "ctrl+u"))
      .toEqual(["3", "1"]);
  });
});

describe("adapters", () => {
  it("Claude Code and Codex can be configured and started; Cursor stays import-only", () => {
    expect(capabilitiesFor(claudeAdapter)).toContain("session.configure");
    expect(capabilitiesFor(codexAdapter)).toContain("session.configure");
    expect(capabilitiesFor(cursorAdapter)).not.toContain("session.configure");
    expect(claudeAdapter.launch?.kind).toBe("claude");
    expect(codexAdapter.launch?.kind).toBe("codex");
    expect(cursorAdapter.launch).toBeUndefined();
  });
});

describe("Grok settings", () => {
  const footer = (text: string) => `  ╰────────────────────── ${text} ─╯`;
  beforeEach(() => setGrokModels(["grok-4.7", "grok-4.6", "claude-opus-5-5"]));
  afterEach(() => setGrokModels(null));

  it("reads model, effort and mode from the input box border, and lists `grok models`", () => {
    expect(grokFooter(["  │ ❯   │", footer("Grok 4.6 (low) · plan"), "  Shift+Tab:mode"])).toEqual({ label: "Grok 4.6", thinkingLevel: "low", mode: "plan" });
    expect(grokFooter([footer("Grok 4.7 (high) · always-approve")])?.mode).toBe("bypassPermissions");
    expect(grokFooter([footer("Grok 4.7 (high) · auto-review")])?.mode).toBe("auto");
    expect(grokFooter([footer("Grok 4.7 (high)")])).toEqual({ label: "Grok 4.7", thinkingLevel: "high", mode: null });
    expect(grokNames("grok-4.6", "Grok 4.6")).toBe(true);
    expect(grokNames("claude-opus-5-5", "Opus 5.5")).toBe(true);
    expect(grokNames("grok-4.6", "Grok 4.7")).toBe(false);
    expect(parseGrokModels("Default model: default\n\nAvailable models:\n  * default (default)\n  - grok-4.7\n  - gpt-6-sol\n")).toEqual(["grok-4.7", "gpt-6-sol"]);
  });

  it("starts a new agent with -m, --reasoning-effort and --permission-mode", () => {
    expect(grokLaunchArgs({ ...base, model: "grok-4.6", thinkingOption: "low", mode: "plan" }))
      .toEqual(["-m", "grok-4.6", "--reasoning-effort", "low", "--permission-mode", "plan"]);
    expect(() => grokLaunchArgs({ ...base, model: "a b" })).toThrow();
  });

  it("puts its config back only when nothing but the saved defaults changed", () => {
    const before = "[models]\ndefault = \"default\"\n";
    expect(onlyDefaultsChanged(before, "[models]\ndefault = \"grok-4.6\"\ndefault_reasoning_effort = \"low\"\n\n[ui]\npermission_mode = \"ask\"\n")).toBe(true);
    expect(onlyDefaultsChanged(before, "[models]\ndefault = \"grok-4.6\"\n[mcp]\nx = 1\n")).toBe(false);
  });

  it("switches model with effort through /model, cycles the mode, and restores the saved defaults", async () => {
    const dir = join(home, "grok");
    mkdirSync(dir, { recursive: true });
    process.env.GROK_HOME = dir;
    const original = "[models]\ndefault = \"default\"\n";
    writeFileSync(join(dir, "config.toml"), original);
    const pane = new FakePane();
    let state = { label: "Grok 4.6", level: "low", mode: "plan" };
    const draw = () => { pane.screen = [footer(`${state.label} (${state.level}) · ${state.mode}`)]; };
    draw();
    pane.onText = (text) => {
      if (text === "/model grok-4.7 high") { state = { ...state, label: "Grok 4.7", level: "high" }; writeFileSync(join(dir, "config.toml"), "[models]\ndefault = \"grok-4.7\"\n"); }
      draw();
    };
    const cycle = ["plan", "ask", "auto-review", "always-approve"];
    pane.onKey = (key) => { if (key === "shift+tab") { state = { ...state, mode: cycle[(cycle.indexOf(state.mode) + 1) % cycle.length]! }; draw(); } };
    try {
      const result = await configureGrok(target(pane), { model: "grok-4.7", thinkingLevel: "high", mode: "auto" }, undefined, snapshots({}).ctx);
      expect(pane.typedCommands).toEqual(["/model grok-4.7 high"]);
      expect(result).toMatchObject({ type: "configured", config: { model: "grok-4.7", thinkingLevel: "high", mode: "auto" } });
      expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(original);
      expect(await configureGrok(target(pane), { model: "gpt-9" }, undefined, snapshots({}).ctx)).toMatchObject({ type: "rejected", code: "invalid_model" });
      expect(await configureGrok(target(pane), { mode: "dontAsk" }, undefined, snapshots({}).ctx)).toMatchObject({ type: "rejected", code: "mode_unavailable" });
      expect(state.mode).toBe("auto-review");
    } finally { delete process.env.GROK_HOME; }
  });
});

describe("agents on other machines", () => {
  beforeEach(() => setGrokModels(["grok-4.7"]));
  afterEach(() => setGrokModels(null));
  const remote = (pane: FakePane, kind: string): ConfigTarget => ({ ...target(pane), pane: { ...target(pane).pane!, kind } });

  it("Claude Code: confirmed by a new reply line on screen, nothing restored, other kinds' models refused", async () => {
    writeClaudeSettings({ model: "fable" });
    const pane = new FakePane();
    pane.screen = ["▝▜██████▀  Opus 5.5 with low effort · Claude Ultra", "  ⎿  Set model to Sonnet 5.5 and saved as your default for new sessions", "  ⏸ manual mode on"];
    pane.onText = (text) => { if (text === "/model claude-sonnet-5-5") pane.screen = [...pane.screen.slice(0, -1), "  ⎿  Set model to Sonnet 5.5 and saved as your default for new sessions", "  ⏸ manual mode on"]; };
    const read = await remoteAdapter.readConfig!(remote(pane, "claude"));
    expect(read).toMatchObject({ model: "claude-sonnet-5-5", mode: "manual" });
    expect(read.models.map((model) => model.id)).toEqual(expect.arrayContaining(["claude-opus-5-5", "grok-4.7"]));
    const result = await remoteAdapter.configure!(remote(pane, "claude"), { model: "claude-sonnet-5-5" });
    expect(result).toMatchObject({ type: "configured", config: { model: "claude-sonnet-5-5" } });
    expect(JSON.parse(readFileSync(join(home, "claude", "settings.json"), "utf8"))).toEqual({ model: "fable" });
    expect(await remoteAdapter.configure!(remote(pane, "claude"), { model: "grok-4.7" })).toMatchObject({ type: "rejected", code: "invalid_model" });
  });

  it("refuses kinds without settings and lists every kind's models for the provider", async () => {
    const pane = new FakePane();
    expect(await remoteAdapter.configure!(remote(pane, "gemini"), { model: "x" })).toMatchObject({ type: "rejected", code: "unsupported" });
    await expect(remoteAdapter.readConfig!(remote(pane, "gemini"))).rejects.toThrow();
    const catalog = await remoteAdapter.catalog!();
    expect(catalog.models.map((model) => model.id)).toEqual(expect.arrayContaining(["claude-fable-5-2", "grok-4.7"]));
    expect(capabilitiesFor(remoteAdapter)).toContain("session.configure");
    expect(capabilitiesFor(grokAdapter)).toContain("session.configure");
    expect(grokAdapter.launch?.kind).toBe("grok");
  });
});

describe("starting an agent that saves its options", () => {
  it("puts the defaults back after the start, even when it fails", async () => {
    const { launchAgent } = await import("../server/launch.js");
    const calls: string[] = [];
    const adapter = { ...grokAdapter, launch: { kind: "grok", args: () => [], keepDefaults: async () => { calls.push("kept"); return async () => { calls.push("restored"); }; } } };
    await expect(launchAgent({ request: async () => { throw new Error("no herdr"); }, checkDirectory: async () => { throw new Error("missing"); } },
      adapter, { ...base, cwd: "/nowhere" }, new AbortController().signal)).rejects.toThrow();
    expect(calls).toEqual(["kept", "restored"]);
  });
});
