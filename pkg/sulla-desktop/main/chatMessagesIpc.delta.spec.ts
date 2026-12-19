// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { ChatThreadDeltaValidator } from './chatMessagesIpc';

// Story: Jonathon’s chat saves reject malformed renderer payloads before corrupting durable history.
// Asked: 2026-12-10 · Source: wake-load epic F3 brief
// Catches: invalid ids, mismatched threads, or malformed message/removal payloads reaching Postgres.
describe('ChatThreadDeltaValidator', () => {
  const valid = { state: { thread: { id: 'thread-1' } }, messages: [{ id: 'm1' }], removedMessageIds: ['m0'], approxBytes: 12 };
  it('accepts a well-shaped matching delta', () => expect(new ChatThreadDeltaValidator().problem('thread-1', valid)).toBeNull());
  it.each([
    ['', valid],
    ['thread-1', null],
    ['thread-1', { ...valid, state: { thread: { id: 'other' } } }],
    ['thread-1', { ...valid, messages: [null] }],
    ['thread-1', { ...valid, removedMessageIds: [1] }],
    ['thread-1', { ...valid, approxBytes: Number.NaN }],
  ])('rejects bad shape %#', (id, delta) => expect(new ChatThreadDeltaValidator().problem(id, delta)).toEqual(expect.any(String)));
});
