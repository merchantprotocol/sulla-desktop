// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { PromptSnapshotDeduplicator, type PromptDedupEvent } from '@pkg/agent/services/PromptSnapshotDeduplicator';
import { TrainingLogPromptRebuilder } from '@pkg/agent/services/trainingLogs/TrainingLogPromptRebuilder';

const TOOLS = Array.from({ length: 12 }, (_, index) => ({
  name:        `tool_${ index }`,
  description: `Synthetic tool ${ index } `.repeat(20),
  input:       { type: 'object', properties: { query: { type: 'string' } } },
}));
const SYSTEM = 'You are a synthetic test agent. '.repeat(200);

interface FullRequest extends PromptDedupEvent {
  type:      'llm_call';
  direction: 'request';
  model:     string;
  system:    string;
  tools:     unknown[];
  messages:  { role: string; content: string }[];
}

/** One growing conversation, the way the graph sends it: every call carries the whole prompt. */
class SyntheticConversation {
  private messages: { role: string; content: string }[] = [{ role: 'user', content: 'Start the synthetic task.' }];
  private system = SYSTEM;
  private call = 0;

  request(): FullRequest {
    this.call += 1;
    return {
      ts:        new Date(Date.UTC(2026, 11, 15, 18, 0, this.call)).toISOString(),
      type:      'llm_call',
      direction: 'request',
      model:     `model-${ this.call % 3 }`,
      system:    this.system,
      tools:     TOOLS,
      messages:  this.messages.map(message => ({ ...message })),
    };
  }

  reply(): void {
    this.messages.push({ role: 'assistant', content: `Step ${ this.call } done.` });
    this.messages.push({ role: 'user', content: `Tool result for step ${ this.call }.` });
  }

  changeSystem(): void {
    this.system = `${ SYSTEM } Context refreshed at call ${ this.call }.`;
  }

  trimOldest(count: number): void {
    this.messages = this.messages.slice(count);
  }
}

function encodeAll(requests: FullRequest[], dedup = new PromptSnapshotDeduplicator()): string[] {
  return requests.flatMap(request => dedup.encode('conv-synthetic', request).records.map(record => JSON.stringify(record)));
}

describe('PromptSnapshotDeduplicator + TrainingLogPromptRebuilder', () => {
  // Human story: a user with training logs on gets the full prompt written once and again only when it changes, and can still rebuild every call's exact prompt from the file.
  // Requested: 2026-12-15 17:31 PT
  // Source: TRAINING-LOGS-BRIEF.md (Jonathon quote) · ACCEPTANCE-training-logs.md L7, L8
  // Regression caught: a system-prompt change or a trim referenced against the old snapshot (wrong prompt rebuilt), or any call's rebuilt prompt/model differing from what was sent.
  it('rebuilds every call exactly and writes a new full snapshot when the system prompt changes or messages are trimmed', () => {
    const conversation = new SyntheticConversation();
    const requests: FullRequest[] = [];

    for (let call = 1; call <= 30; call += 1) {
      if (call === 11) conversation.changeSystem();
      if (call === 21) conversation.trimOldest(6);
      requests.push(conversation.request());
      conversation.reply();
    }

    const lines = encodeAll(requests);
    const snapshots = lines.map(line => JSON.parse(line)).filter(record => record.type === 'prompt_snapshot');

    // First call, the system change and the trim: three full prompts, no more.
    expect(snapshots).toHaveLength(3);
    expect(snapshots[1].system).toBe(requests[10].system);
    expect(snapshots[2].messages).toEqual(requests[20].messages);

    const rebuilt = new TrainingLogPromptRebuilder().rebuildLines(lines);

    expect(rebuilt).toHaveLength(requests.length);
    rebuilt.forEach((prompt, index) => {
      const sent = requests[index];

      expect({ callIndex: prompt.callIndex, system: prompt.system, tools: prompt.tools, messages: prompt.messages })
        .toEqual({ callIndex: index, system: sent.system, tools: sent.tools, messages: sent.messages });
      expect(prompt.request.model).toBe(sent.model);
      expect(prompt.request.ts).toBe(sent.ts);
    });
  });

  // Human story: with training logs on, a long run writes far less data because the prompt is no longer repeated in full on every call.
  // Requested: 2026-12-15 17:31 PT
  // Source: ACCEPTANCE-training-logs.md L7 ("100+ calls produces at least 10x less data")
  // Regression caught: the full prompt (system + tools + history) written on every call again, or a delta that repeats old messages.
  it('stores a 120-call run in at least 10x less data than writing the full prompt each call', () => {
    const conversation = new SyntheticConversation();
    const requests: FullRequest[] = [];

    for (let call = 1; call <= 120; call += 1) {
      requests.push(conversation.request());
      conversation.reply();
    }

    const fullBytes = requests.reduce((total, request) => total + Buffer.byteLength(JSON.stringify(request) + '\n'), 0);
    const lines = encodeAll(requests);
    const dedupBytes = lines.reduce((total, line) => total + Buffer.byteLength(line + '\n'), 0);

    expect(fullBytes / dedupBytes).toBeGreaterThanOrEqual(10);
    // Still lossless at this size.
    expect(new TrainingLogPromptRebuilder().rebuildLines(lines).at(-1)?.messages).toEqual(requests.at(-1)?.messages);
  });

  // Human story: many agents log at once; one conversation's prompt must never be rebuilt from another conversation's snapshot.
  // Requested: 2026-12-15 17:31 PT
  // Source: TRAINING-LOGS-BRIEF.md break-it charter ("Many agents writing at once") · ACCEPTANCE-training-logs.md L8
  // Regression caught: shared dedup state making conversation B's first call a delta of conversation A (B's file unrebuildable).
  it('keeps each conversation self-contained when calls interleave', () => {
    const dedup = new PromptSnapshotDeduplicator();
    const a = new SyntheticConversation();
    const b = new SyntheticConversation();
    const linesA: string[] = [];
    const linesB: string[] = [];
    const sentB: FullRequest[] = [];

    for (let call = 0; call < 5; call += 1) {
      linesA.push(...dedup.encode('conv-a', a.request()).records.map(record => JSON.stringify(record)));
      a.reply();
      const requestB = b.request();
      sentB.push(requestB);
      linesB.push(...dedup.encode('conv-b', requestB).records.map(record => JSON.stringify(record)));
      b.reply();
    }

    expect(linesB.map(line => JSON.parse(line).type)[0]).toBe('prompt_snapshot');
    expect(new TrainingLogPromptRebuilder().rebuildLines(linesB).map(prompt => prompt.messages)).toEqual(sentB.map(request => request.messages));
    expect(new TrainingLogPromptRebuilder().rebuildLines(linesA)).toHaveLength(5);
  });
});

describe('CLI prompt snapshot deduplication', () => {
  const cliPrompt = (ts: string, model: string, prompt = 'same prompt'): PromptDedupEvent => ({
    ts, type: 'cli_event', agent: 'codex', model,
    event: { type: 'prompt', stdin: 'synthetic stdin', prompt, system_prompt: 'synthetic system' },
  });

  // Story: Repeated identical CLI prompts in one conversation store one full snapshot plus references, while each row keeps its own metadata and a distinct prompt gets its own snapshot.
  // Asked: 2026-12-23 · Source: slow-backend follow-ups / transcript ingest reduction brief, S1, S4, S6
  // Catches: repeated prompt bytes being stored N times, reference rows losing their timestamp/model, or distinct prompts sharing a snapshot.
  it('stores one snapshot for repeats, preserves row metadata, and snapshots distinct prompts', () => {
    const dedup = new PromptSnapshotDeduplicator();
    const first = dedup.encode('conversation-a', cliPrompt('2026-12-23T10:00:00Z', 'model-a')).records;
    const repeated = dedup.encode('conversation-a', cliPrompt('2026-12-23T10:01:00Z', 'model-b')).records;
    const distinct = dedup.encode('conversation-a', cliPrompt('2026-12-23T10:02:00Z', 'model-c', 'different prompt')).records;
    const firstSnapshots = first.filter(row => row.type === 'prompt_snapshot');
    const firstPromptSnapshot = firstSnapshots.find(row => row.snapshotField === 'prompt');
    expect(first.map(row => row.type)).toEqual(['prompt_snapshot', 'prompt_snapshot', 'prompt_snapshot', 'cli_event']);
    expect(firstSnapshots.map(row => row.snapshotField)).toEqual(['stdin', 'prompt', 'system_prompt']);
    expect(repeated).toHaveLength(1);
    expect(repeated[0]).toMatchObject({ ts: '2026-12-23T10:01:00Z', model: 'model-b', agent: 'codex', type: 'cli_event', promptRef: firstPromptSnapshot?.snapshotId, event: { type: 'prompt' } });
    expect(repeated[0].promptFieldRefs).toEqual(Object.fromEntries(firstSnapshots.map(row => [row.snapshotField, row.snapshotId])));
    expect(JSON.stringify(repeated[0])).not.toContain('synthetic stdin');
    expect(distinct.map(row => row.type)).toEqual(['prompt_snapshot', 'cli_event']);
    expect(distinct[0].snapshotField).toBe('prompt');
    expect(distinct[0].snapshotId).not.toBe(firstPromptSnapshot?.snapshotId);
  });

  // risk: prompt retention — the dedupe cache and database retention share the exact 24-hour snapshot reuse boundary.
  it('reuses a CLI snapshot through 24 hours and emits it again after the reuse window', () => {
    let now = 1_000;
    const dedup = new PromptSnapshotDeduplicator(undefined, () => now);
    const first = dedup.encode('conversation-a', cliPrompt('2026-12-23T10:00:00Z', 'model-a')).records;
    const expectedReuseWindowMs = 24 * 60 * 60 * 1_000;
    expect(PromptSnapshotDeduplicator.cliSnapshotReuseWindowMs).toBe(expectedReuseWindowMs);
    now += expectedReuseWindowMs;
    const atBoundary = dedup.encode('conversation-a', cliPrompt('2026-12-24T10:00:00Z', 'model-b')).records;
    now += 1;
    const afterBoundary = dedup.encode('conversation-a', cliPrompt('2026-12-24T10:00:00.001Z', 'model-c')).records;

    expect(first.map(row => row.type)).toEqual(['prompt_snapshot', 'prompt_snapshot', 'prompt_snapshot', 'cli_event']);
    expect(atBoundary.map(row => row.type)).toEqual(['cli_event']);
    expect(afterBoundary.map(row => row.type)).toEqual(['prompt_snapshot', 'prompt_snapshot', 'prompt_snapshot', 'cli_event']);
  });

  // Story: Identical prompts in different conversations never reuse another conversation's stored snapshot.
  // Asked: 2026-12-23 · Source: slow-backend follow-ups / transcript ingest reduction brief, S3
  // Catches: process-global prompt state making a conversation begin with an unresolvable cross-conversation reference.
  it('emits a self-contained snapshot for each conversation', () => {
    const dedup = new PromptSnapshotDeduplicator();
    const a = dedup.encode('conversation-a', cliPrompt('2026-12-23T10:00:00Z', 'model-a')).records;
    const b = dedup.encode('conversation-b', cliPrompt('2026-12-23T10:00:01Z', 'model-b')).records;
    expect(a.map(row => row.type)).toEqual(['prompt_snapshot', 'prompt_snapshot', 'prompt_snapshot', 'cli_event']);
    expect(b.map(row => row.type)).toEqual(['prompt_snapshot', 'prompt_snapshot', 'prompt_snapshot', 'cli_event']);
  });

  // Story: Training-log replay returns every referenced CLI row with its original prompt fields, while legacy full rows pass through unchanged.
  // Asked: 2026-12-23 · Source: slow-backend follow-ups / transcript ingest reduction brief, S2, S5
  // Catches: training exports exposing promptRef stubs or dropping legacy prompt payloads.
  it('replays referenced and legacy CLI prompts losslessly', async() => {
    const dedup = new PromptSnapshotDeduplicator();
    const original = cliPrompt('2026-12-23T10:00:00Z', 'model-a');
    const records = [...dedup.encode('conversation-a', original).records, ...dedup.encode('conversation-a', cliPrompt('2026-12-23T10:01:00Z', 'model-b')).records];
    const legacy = cliPrompt('2026-12-23T10:02:00Z', 'legacy-model', 'legacy full prompt');
    const path = `/tmp/cli-prompt-replay-${ process.pid }-${ Date.now() }.jsonl`;
    const { writeFile, unlink } = await import('node:fs/promises');
    await writeFile(path, [...records, legacy].map(row => JSON.stringify(row)).join('\n'));
    try {
      const replayed: Record<string, unknown>[] = [];
      for await (const row of new TrainingLogPromptRebuilder().cliPrompts(path)) replayed.push(row);
      expect(replayed).toHaveLength(3);
      expect(replayed[0]).toEqual(original);
      expect(replayed[1]).toMatchObject({ model: 'model-b', event: original.event });
      expect(replayed[2]).toEqual(legacy);
    } finally { await unlink(path); }
  });
});
