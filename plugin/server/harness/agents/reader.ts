import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { PaneObservation, TranscriptReader, TranscriptSnapshot } from "../types.js";
import type { LocateResult, LocatedTranscript } from "./locate.js";
import { readPaneFacts, type PaneFacts } from "./process.js";
import { claimPrompt } from "./prompts.js";
import { CursorChatSource } from "./cursor-store.js";
import { JsonlDocument, JsonlTail, ZstdJsonlTail, type RecordSource } from "./source.js";
import { TimelineBuilder, type RecordMapper } from "./timeline.js";

/** What the shared reader needs from one agent: how to find its session file, and how to map its records. */
export interface TranscriptAgentSpec {
  /** Adapter id; prefixes row ids. */
  readonly id: string;
  readonly label: string;
  readonly mapper: RecordMapper;
  /** Scan the pane leader's descendants too (the agent runs under a supervisor or wrapper). */
  readonly descendants?: boolean;
  locate(facts: PaneFacts, cwd: string): Promise<LocateResult>;
}

/** How often the session file is looked up again once one is found (a new chat, `/clear` or a resume switches it). */
const RELOCATE_MS = 4000;
/** How often while none has been found yet. */
const SEARCH_MS = 1500;

interface Current {
  located: LocatedTranscript;
  source: RecordSource;
  builder: TimelineBuilder;
  generation: number;
  /** Rows the reader itself added (session switch, read errors), replayed when a whole-document read rebuilds the rows. */
  notes: { key: string; text: string; level?: "warning" }[];
}

/**
 * The timeline of whatever session the pane's agent is running now. Each snapshot first (at most every few seconds)
 * looks the session file up again from live Herdr and process facts, then reads what was appended since the last
 * snapshot. When the agent moves to another session file, rows of the new file follow under new ids, after a notice;
 * rows already shown stay. Snapshots never claim to branch: this is a pane-bound reader whose turns end on Herdr status.
 */
export class AgentTranscriptReader implements TranscriptReader {
  private current: Current | null = null;
  private lastLocate = -Infinity;
  private closed = false;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private watcher?: FSWatcher;
  private watched?: string;
  private timer?: NodeJS.Timeout;
  private switches = 0;
  private errors = 0;
  private readError?: string;
  /** The prompt claimed for each user row id, so a rebuilt row keeps its clientMessageId (null: none was claimed). */
  private readonly claims = new Map<string, string | null>();
  /** Shown while no file is followed and the lookup is ambiguous (one row per distinct message). */
  private readonly waiting: TimelineBuilder;
  private waitingMessages = new Set<string>();

  constructor(private readonly spec: TranscriptAgentSpec, private readonly pane: PaneObservation, private readonly cwd: string,
    private readonly now: () => number = Date.now) {
    this.waiting = new TimelineBuilder(`${spec.id}:pane:${pane.terminalId}`);
  }

  /** The file being followed, for diagnostics and tests. */
  get located(): LocatedTranscript | null { return this.current?.located ?? null; }

  snapshot(signal?: AbortSignal): Promise<TranscriptSnapshot> {
    const run = this.chain.then(() => this.read(signal));
    this.chain = run.catch(() => {});
    return run;
  }

  private builderFor(located: LocatedTranscript, generation: number): TimelineBuilder {
    const namespace = `${this.spec.id}:${located.key}${generation ? `:r${generation}` : ""}`;
    const builder = new TimelineBuilder(namespace, { onUser: (text, id) => this.claim(text, id) });
    if (located.title) builder.title = located.title;
    return builder;
  }

  private claim(text: string, id: string): string | undefined {
    if (!this.claims.has(id)) {
      this.claims.set(id, claimPrompt(this.pane.request, this.pane.terminalId, text) ?? null);
      // Bounded: ids of rows long scrolled away are not needed again.
      if (this.claims.size > 2048) this.claims.delete(this.claims.keys().next().value!);
    }
    return this.claims.get(id) ?? undefined;
  }

  private note(current: Current, note: Current["notes"][number]): void {
    current.notes.push(note);
    current.builder.notice(note.key, note.text, undefined, note.level);
  }

  private async relocate(signal?: AbortSignal): Promise<void> {
    const interval = this.current ? RELOCATE_MS : SEARCH_MS;
    if (this.now() - this.lastLocate < interval || this.pane.signal.aborted) return;
    this.lastLocate = this.now();
    let located: LocateResult;
    try {
      const facts = await readPaneFacts(this.pane, { withDescendants: this.spec.descendants === true, ...(signal ? { signal } : {}) });
      located = await this.spec.locate(facts, this.cwd);
    } catch {
      // Herdr or the process could not be read now: keep following the file we have and look again later.
      return;
    }
    if (located && "ambiguous" in located) {
      // Keep following the file already found (it was this pane's); with none, say why nothing is shown.
      if (!this.current && !this.waitingMessages.has(located.ambiguous)) {
        this.waitingMessages.add(located.ambiguous);
        this.waiting.notice(`wait-${this.waitingMessages.size}`, located.ambiguous, undefined, "warning");
      }
      return;
    }
    if (!located || located.path === this.current?.located.path) {
      if (located?.title && this.current) this.current.builder.title = located.title;
      return;
    }
    const previous = this.current;
    const source = located.format === "zstd" ? new ZstdJsonlTail(located.path)
      : located.format === "cursor-store" ? new CursorChatSource(located.path, located.transcript ?? "")
        : located.format === "jsonl-document" ? new JsonlDocument(located.path) : new JsonlTail(located.path);
    const current: Current = { located, source, builder: this.builderFor(located, 0), generation: 0, notes: [] };
    if (previous) {
      this.switches++;
      this.note(current, { key: `switch-${this.switches}`, text: `${this.spec.label} moved to another session (${located.key}); its messages follow.` });
    }
    this.current = current;
    this.ensureWatcher();
  }

  private async read(signal?: AbortSignal): Promise<TranscriptSnapshot> {
    if (this.closed) throw new Error(`${this.spec.label} transcript reader is closed`);
    signal?.throwIfAborted();
    await this.relocate(signal);
    const current = this.current;
    let updatedAt: string | undefined;
    if (current) {
      let read: Awaited<ReturnType<RecordSource["read"]>>;
      try {
        read = await current.source.read(signal);
        this.readError = undefined;
      } catch (error) {
        signal?.throwIfAborted();
        // Shown once per distinct problem; the next snapshot tries again.
        const message = error instanceof Error ? error.message : String(error);
        if (message !== this.readError) {
          this.readError = message;
          this.errors++;
          this.note(current, { key: `read-error-${this.errors}`, text: `Paseo could not read ${this.spec.label}'s session file: ${message}`, level: "warning" });
        }
        read = { records: [], reset: false, exists: true };
      }
      if (read.whole) {
        // The whole document again: rebuild under the same ids. Unchanged rows hash the same and are not sent again;
        // rows the writer dropped stay in Paseo's history.
        current.builder = this.builderFor(current.located, current.generation);
        for (const note of current.notes) current.builder.notice(note.key, note.text, undefined, note.level);
      } else if (read.reset) {
        // The file was rewritten: start a fresh reading under new row ids, so no old id is reused for other content.
        current.generation++;
        current.builder = this.builderFor(current.located, current.generation);
      }
      for (const { value, key } of read.records) {
        try { this.spec.mapper(current.builder, value, key); } catch { /* one malformed record never stops the timeline */ }
      }
      updatedAt = read.updatedAt;
    }
    const built = current?.builder.build();
    const waiting = current ? [] : this.waiting.build().items;
    return {
      items: built?.items ?? waiting,
      timestamps: built?.timestamps ?? {},
      ...(built?.title ? { title: built.title } : {}),
      ...(built?.updatedAt ?? updatedAt ? { updatedAt: built?.updatedAt ?? updatedAt } : {}),
      chainHead: null,
      chainIds: [],
      turnState: built?.turnState ?? "idle",
      ...(built?.lastTurnEnd ? { lastTurnEnd: built.lastTurnEnd } : {}),
      ...(built?.lastTurnEndId ? { lastTurnEndId: built.lastTurnEndId } : {}),
      ...(built?.settings?.model !== undefined ? { model: built.settings.model } : {}),
      ...(built?.settings?.thinkingLevel !== undefined ? { thinkingLevel: built.settings.thinkingLevel } : {}),
      ...(built?.settings?.mode !== undefined ? { mode: built.settings.mode } : {}),
      ...(built?.settings?.usage !== undefined ? { contextUsage: built.settings.usage } : {}),
      extendsPrevious: () => true,
    };
  }

  private notify(): void {
    if (!this.closed) for (const listener of this.listeners) listener();
  }

  private ensureWatcher(): void {
    const path = this.current?.located.path;
    if (this.closed || !this.listeners.size || !path || this.watched === path) return;
    this.watcher?.close();
    this.watcher = undefined;
    this.watched = path;
    try {
      const handle = watch(dirname(path), { persistent: false }, (_event, name) => {
        // `store.db` changes land in `store.db-wal` first.
        if (!name || name.toString().startsWith(basename(path))) this.notify();
      });
      handle.on("error", () => {
        handle.close();
        if (this.watcher === handle) { this.watcher = undefined; this.watched = undefined; }
      });
      this.watcher = handle;
    } catch {
      // The folder may not exist yet; the interval keeps polling.
      this.watched = undefined;
    }
  }

  subscribe(listener: () => void): () => void {
    if (this.closed) throw new Error(`${this.spec.label} transcript reader is closed`);
    this.listeners.add(listener);
    this.ensureWatcher();
    if (!this.timer) {
      this.timer = setInterval(() => { this.ensureWatcher(); this.notify(); }, 2000);
      this.timer.unref();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.stopWatching();
    };
  }

  private stopWatching(): void {
    this.watcher?.close();
    this.watcher = undefined;
    this.watched = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
    this.stopWatching();
  }
}
