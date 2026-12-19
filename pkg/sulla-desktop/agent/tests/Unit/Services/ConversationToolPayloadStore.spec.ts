// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { expect, it, vi } from 'vitest';

import {
  ConversationToolPayloadStore,
  type ConversationToolEventSource,
} from '@pkg/main/conversationToolPayloadStore';

// risk: data accuracy — expanding a large Detailed tool row must recover every character from its stored transcript event.
it('loads the complete 5 MB tool result by thread and tool id and rejects invalid or incomplete records', async() => {
  const result = `RESULT_START:${ 'x'.repeat(5_000_000) }:RESULT_END`;
  const events = new Map<string, Record<string, unknown>>([
    ['thread-1:run-1', { type: 'tool_call', toolCallId: 'run-1', toolName: 'exec', result }],
    ['thread-1:no-result', { type: 'tool_call', toolCallId: 'no-result', toolName: 'exec', args: { path: 'redacted' } }],
    ['thread-1:wrong-type', { type: 'message', toolCallId: 'wrong-type', result: 'ignored' }],
  ]);
  const history: ConversationToolEventSource = {
    findToolCallResult: vi.fn(async(threadId: string, toolCallId: string) => events.get(`${ threadId }:${ toolCallId }`) ?? null),
  };
  const store = new ConversationToolPayloadStore(history);

  const event = await store.load('thread-1', 'run-1') as { result: string; toolCallId: string };
  expect(event).toMatchObject({ toolCallId: 'run-1', result });
  expect(await store.load('thread-1', 'missing')).toBeNull();
  expect(await store.load('thread-1', 'no-result')).toBeNull();
  expect(await store.load('thread-1', 'wrong-type')).toBeNull();
  expect(await store.load('thread-1', 'bad\nid')).toBeNull();
  expect(await store.load('', 'run-1')).toBeNull();
});

// risk: data accuracy — reused tool-call IDs must resolve to the latest complete result returned by stored history.
it('returns the result-bearing event for a reused tool-call ID', async() => {
  const history: ConversationToolEventSource = {
    findToolCallResult: vi.fn(async() => ({
      type: 'tool_call',
      toolCallId: 'reused-run',
      args: { attempt: 2 },
      result: 'latest result',
    })),
  };
  const store = new ConversationToolPayloadStore(history);

  const event = await store.load('thread-reused', 'reused-run') as { args: { attempt: number }; result: string };
  expect(event).toMatchObject({ args: { attempt: 2 }, result: 'latest result' });
});
