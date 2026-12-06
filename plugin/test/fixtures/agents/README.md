# Agent transcript fixtures

Small session files for the Claude Code, Codex, Cursor CLI and DSH readers (`server/harness/agents/`). They contain no
real conversation text.

| File | Made from |
|---|---|
| `claude-session.jsonl` | A Claude Code 2.1.337 test session (one prompt, one `Bash` call) with every free-text value replaced by a placeholder or invented text, paths set to `/work/demo`; then records in the shapes Claude Code writes for thinking, a slash command, a meta caveat, a sidechain call, a failed tool result, an interrupt, a compaction boundary and summary, an image prompt and an unknown `queue-operation` type. The last line is torn (no newline). |
| `codex-rollout.jsonl` | A Codex 0.174.0 test rollout, sanitized the same way (`session_meta` reduced to id, cwd and version); then a second turn in the `item_completed` shapes seen in real rollouts: reasoning, a file change (add and update), a failed MCP call, a failed command, a compaction and `turn_aborted`. Torn last line. |
| `codex-rollout-legacy.jsonl` | Invented content in the older rollout shapes (`user_message` / `agent_message` events, `function_call` / `function_call_output`, `compacted`). |
| `cursor-transcript.jsonl` | The first four lines are a cursor-agent 2026.10.22 test chat (a prompt asking to run `echo`); the rest is invented content in the writer's shapes (`text`, `tool_use`, `turn_ended` with `aborted` / `error`, an unknown record type). Torn last line. |
| `cursor-store-messages.json` | Messages in the shapes of a cursor-agent 2026.10.22 `store.db` (AI SDK JSON blobs: user text, assistant reasoning, text and `tool-call` parts, `tool` results with Cursor's `highLevelToolCallResult`), modelled on a test chat; invented content, with the system prompt and `<user_info>` context as placeholders. The tests write them into a SQLite store with a protobuf root listing them in order, as Cursor does. |
| `dsh-session.v4.jsonl.zstd` | Invented content in DSH 0.2 session v4 record shapes, written as four concatenated zstd frames (one per write, as DSH does). |
| `dsh-session-torn.v4.jsonl.zstd` | The same plus a truncated fifth frame (a write in progress). |
