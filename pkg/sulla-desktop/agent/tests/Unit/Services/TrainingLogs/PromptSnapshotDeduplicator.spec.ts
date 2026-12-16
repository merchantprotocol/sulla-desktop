// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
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
