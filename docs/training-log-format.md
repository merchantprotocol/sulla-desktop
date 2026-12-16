# Training log format (`conv_<id>.jsonl`)

Training logs are an optional, **write-only** export for people who turn on
**Preferences → Training logs**. They are off by default. Conversation history
never comes from these files; it comes from Postgres. Sulla never deletes,
truncates, rotates or caps a training-log file.

- **Where:** the folder chosen in Preferences (default `~/sulla/logs`). Only the
  default folder is ever created by Sulla. If the chosen folder is missing or not
  writable, nothing is written anywhere.
- **File name:** `conv_<safeId>.jsonl`, where `safeId` is the conversation id with
  every character outside `a-z A-Z 0-9 . _ -` replaced by `_`, cut to 200
  characters.
- **Lines:** one JSON object per line, in the order events happened. Every
  record has `ts` (ISO time) and `type`. Crypto-wallet tool calls and results are
  removed before writing (`WalletProvenanceFilter`).

Code: `pkg/sulla-desktop/agent/services/trainingLogs/` (writer, rebuilder) and
`pkg/sulla-desktop/agent/services/PromptSnapshotDeduplicator.ts` (the
prompt-once encoding, shared with the Postgres transcript writer).

## Record types

| `type` | What it holds |
|---|---|
| `prompt_snapshot` | A full prompt: `snapshotId`, `messages`, and `system` / `tools` when the call had them. |
| `llm_call` with `direction: "request"` | One model call: `promptRef`, `promptBase`, `baseMessageCount`, `newMessages`, plus the call's own fields (`model`, `provider`, `nodeName`, `maxTokens`, `temperature`, `format`, `streaming`, prompt metrics). No full prompt. |
| anything else | Written unchanged, as SullaLogger records it (`llm_call` responses, `message`, `tool_call`, `graph_started`, `graph_completed`, …). |

### `prompt_snapshot`

Written on the first call of a conversation run, and again whenever the prompt
changes in a way that is not "messages added at the end": a different system
prompt, different tools, or any earlier message changed or removed (context
refresh, trim, compaction). `snapshotId` is `ps_` plus a content hash of the
system prompt, tools and messages, so the same prompt always has the same id. A
snapshot already written in the file is referenced again instead of repeated.

### `llm_call` request fields

| Field | Meaning |
|---|---|
| `promptRef` | `snapshotId` of the snapshot this call's prompt is built on. `system` and `tools` come from that snapshot. |
| `promptBase` | `"snapshot"`: messages start from the snapshot's messages. `"previous"`: messages start from the previous request in this file (which used the same `promptRef`). |
| `baseMessageCount` | How many messages to take from the start of the base. |
| `newMessages` | Messages added after those. Empty when `promptBase` is `"snapshot"`. |

A run starts over with a fresh snapshot after `graph_completed`,
`graph_aborted` or `workflow_completed`, after the switch is turned back on,
after the folder changes, and after a write fails.

## Rebuilding a call's full prompt

Read the file top to bottom and keep:
- every `prompt_snapshot` by `snapshotId`;
- the messages of the last request you rebuilt.

For each `llm_call` request:

```
base     = promptBase == "snapshot" ? snapshots[promptRef].messages : previousRequestMessages
messages = base[0 : baseMessageCount] + newMessages
system   = snapshots[promptRef].system
tools    = snapshots[promptRef].tools
```

A request without `promptRef` is an older line that still carries its whole
prompt in `messages` / `tools`; use it as it is.

In code:

```ts
import { TrainingLogPromptRebuilder } from '@pkg/agent/services/trainingLogs/TrainingLogPromptRebuilder';

const rebuilder = new TrainingLogPromptRebuilder();
const call = await rebuilder.rebuildCall('/Users/me/sulla/logs/conv_thread_123.jsonl', 2); // third call
for await (const prompt of rebuilder.prompts('/Users/me/sulla/logs/conv_thread_123.jsonl')) {
  // prompt.messages, prompt.system, prompt.tools, prompt.request (model, params, metrics)
}
```

## Example

Three calls, each adding messages, then a system-prompt change:

```jsonl
{"ts":"2026-12-15T18:00:00.000Z","type":"prompt_snapshot","snapshotId":"ps_4f1c…","tools":[{"name":"exec"}],"messages":[{"role":"system","content":"You are Sulla."},{"role":"user","content":"List my files"}]}
{"ts":"2026-12-15T18:00:00.000Z","type":"llm_call","direction":"request","model":"claude-sonnet-5-5","provider":"anthropic","promptRef":"ps_4f1c…","promptBase":"snapshot","baseMessageCount":2,"newMessages":[]}
{"ts":"2026-12-15T18:00:02.000Z","type":"llm_call","direction":"response","content":"…"}
{"ts":"2026-12-15T18:00:03.000Z","type":"llm_call","direction":"request","model":"claude-sonnet-5-5","provider":"anthropic","promptRef":"ps_4f1c…","promptBase":"previous","baseMessageCount":2,"newMessages":[{"role":"assistant","content":"Running ls"},{"role":"tool","content":"a.txt b.txt"}]}
{"ts":"2026-12-15T18:00:05.000Z","type":"llm_call","direction":"request","model":"claude-sonnet-5-5","provider":"anthropic","promptRef":"ps_4f1c…","promptBase":"previous","baseMessageCount":4,"newMessages":[{"role":"assistant","content":"Two files."},{"role":"user","content":"Thanks"}]}
{"ts":"2026-12-15T18:00:09.000Z","type":"prompt_snapshot","snapshotId":"ps_9a07…","tools":[{"name":"exec"}],"messages":[{"role":"system","content":"You are Sulla. Today is Tuesday."},{"role":"user","content":"List my files"},{"role":"assistant","content":"Running ls"},{"role":"tool","content":"a.txt b.txt"},{"role":"assistant","content":"Two files."},{"role":"user","content":"Thanks"}]}
{"ts":"2026-12-15T18:00:09.000Z","type":"llm_call","direction":"request","model":"claude-sonnet-5-5","provider":"anthropic","promptRef":"ps_9a07…","promptBase":"snapshot","baseMessageCount":6,"newMessages":[]}
```

The third call's prompt is the system and user messages from `ps_4f1c…`, plus
the two messages added by the second call, plus its own two: six messages,
with the tools from `ps_4f1c…`. The fourth call changed the system prompt, so it
starts a new snapshot.
