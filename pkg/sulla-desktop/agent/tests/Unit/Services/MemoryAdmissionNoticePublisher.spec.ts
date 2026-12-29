// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { MemoryAdmissionNoticePublisher } from '@pkg/agent/services/MemoryAdmissionNoticePublisher';
import { MemoryWaitNoticeSession } from '@pkg/agent/services/MemoryWaitNoticeSession';

describe('MemoryAdmissionNoticePublisher', () => {
  // Story: A delegated agent's memory hold is shown in the parent chat once and removed there once on release
  // Asked: 2026-12-22 · Source: wake-safeguards/ACCEPTANCE.md (W7)
  // Catches: spawn_agent metadata routing the transient status only to the hidden worker, duplicating it, or never clearing it
  it('sends exactly one waiting and one cleared frame to the spawn-agent parent', () => {
    const send = vi.fn();
    const publisher = new MemoryAdmissionNoticePublisher(() => ({ send }) as any);
    const state = { metadata: {
      isSubAgent: true,
      wsChannel: 'codex-sol-worker',
      threadId: 'worker-thread',
      workflowParentChannel: 'coding-manager',
      managerThreadId: 'parent-thread',
    } } as any;

    publisher.update(state, true, '00000000-0000-4000-8000-000000000004');
    publisher.update(state, false, '00000000-0000-4000-8000-000000000004');

    const parentFrames = send.mock.calls.filter(([channel]) => channel === 'coding-manager');
    expect(parentFrames).toHaveLength(2);
    expect(parentFrames.map(([, frame]) => frame.data.memoryWaitNoticeState)).toEqual(['waiting', 'cleared']);
    expect(parentFrames.map(([, frame]) => frame.data.thread_id)).toEqual(['parent-thread', 'parent-thread']);
    expect(new Set(parentFrames.map(([, frame]) => frame.data.memoryWaitNoticeId)).size).toBe(1);
  });
});

// Story: Jonathon can tell whether a start is held because memory is low or because free memory cannot be read
// Asked: 2026-12-23 · Source: Product Owner W2/W7 ruling
// Catches: both admission reasons rendering the same generic notice text
it('publishes different notice text for low and unreadable memory', () => {
  const send = vi.fn();
  const publisher = new MemoryAdmissionNoticePublisher(() => ({ send }) as any);
  const state = { metadata: { wsChannel: 'sulla-desktop', threadId: 'thread' } } as any;

  publisher.update(state, true, '00000000-0000-4000-8000-000000000005', 'memory_low');
  publisher.update(state, true, '00000000-0000-4000-8000-000000000006', 'memory_unreadable');

  const frames = send.mock.calls.map(([, frame]) => frame.data);
  expect(frames.map(frame => frame.memoryWaitNoticeReason)).toEqual(['memory_low', 'memory_unreadable']);
  expect(frames[0].content).not.toBe(frames[1].content);
  expect(frames[0].content).toContain('memory low');
  expect(frames[1].content).toContain("can't read free memory");
});

// Story: A second memory hold after recovery appears again instead of being swallowed as the already-cleared first episode
// Asked: 2026-12-23 · Source: Product Owner W7 / #4012 ruling
// Catches: reusing one keyed notice token across true-false-true and leaving the second hold invisible
it('uses one token through a reason change and a fresh token for a second wait episode', () => {
  const updates = vi.fn();
  const session = new MemoryWaitNoticeSession({ update: updates } as any, { metadata: {}, messages: [] } as any);

  session.setWaiting(true, 'memory_low');
  session.setWaiting(true, 'memory_unreadable');
  session.setWaiting(false);
  session.setWaiting(true, 'memory_unreadable');
  session.clear();

  const waiting = updates.mock.calls.filter(([, active]) => active);
  expect(waiting).toHaveLength(3);
  expect(waiting.map(([, , token]) => token)).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
  expect(waiting[1][2]).toBe(waiting[0][2]);
  expect(waiting[2][2]).not.toBe(waiting[0][2]);
  expect(waiting.map(([, , , reason]) => reason)).toEqual(['memory_low', 'memory_unreadable', 'memory_unreadable']);

  const cleared = updates.mock.calls.filter(([, active]) => !active);
  expect(cleared.map(([, , token]) => token)).toEqual([waiting[0][2], waiting[2][2]]);
});
