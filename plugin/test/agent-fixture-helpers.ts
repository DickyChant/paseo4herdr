import { fileURLToPath } from "node:url";
import { JsonlTail, ZstdJsonlTail } from "../server/harness/agents/source.js";
import { TimelineBuilder, type BuiltTimeline, type RecordMapper } from "../server/harness/agents/timeline.js";

export const agentFixture = (name: string): string => fileURLToPath(new URL(`./fixtures/agents/${name}`, import.meta.url));

/** Map a whole fixture file with `mapper`, through the same incremental source the reader uses. */
export async function mapFixture(mapper: RecordMapper, path: string, options: { zstd?: boolean; onUser?: (text: string) => string | undefined } = {}): Promise<BuiltTimeline> {
  const source = options.zstd ? new ZstdJsonlTail(path) : new JsonlTail(path);
  const builder = new TimelineBuilder("t", options.onUser ? { onUser: options.onUser } : {});
  const read = await source.read();
  for (const { value, key } of read.records) mapper(builder, value, key);
  return builder.build();
}

/** A compact, readable view of rows for assertions. */
export function summarize(built: BuiltTimeline): string[] {
  return built.items.map((item) => {
    switch (item.type) {
      case "user_message": return `user: ${item.text}`;
      case "assistant_message": return `assistant: ${item.text}`;
      case "reasoning": return `reasoning: ${item.text}`;
      case "tool_call": return `tool ${item.name} [${item.status}] ${item.detail.type}`;
      case "notification": return `notice(${item.level}): ${item.message}`;
      case "error": return `error: ${item.message}`;
      case "compaction": return `compaction${item.preTokens !== undefined ? ` ${item.preTokens}` : ""}`;
      default: return item.type;
    }
  });
}
