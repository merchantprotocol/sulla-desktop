// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { AbortService } from '../../../services/AbortService';

const snapshots = vi.hoisted(() => ({ save: vi.fn((state: any) => Promise.resolve(structuredClone(state))), durableSave: vi.fn(), available: vi.fn(() => Promise.resolve(false)), load: vi.fn() }));
vi.mock('../../../app/Providers/ThreadStateServiceProvider', () => ({ threadStateProvider: { repository: snapshots, redis: { save: snapshots.durableSave, available: snapshots.available, load: snapshots.load } } }));

describe('runtime snapshots', () => {
  it('persists a recovery checkpoint without cloning process-local abort callbacks or changing live cancellation', async() => {
    const { saveThreadState } = await import('../../../nodes/ThreadStateStore');
    const abort = new AbortService();
    const cancelled = vi.fn();
    abort.onAbort(cancelled);
    const state: any = { messages: [{ role: 'user', content: 'work' }], metadata: { threadId: 'one', runtimeTurn: { phase: 'executing' }, options: { abort } } };
    await saveThreadState(state);
    expect(snapshots.save.mock.calls[0][0]).toMatchObject({ metadata: { runtimeTurn: { phase: 'executing' }, options: { abort: undefined } } });
    expect(state.metadata.options.abort).toBe(abort);
    abort.abort();
    expect(cancelled).toHaveBeenCalledOnce();
  });

  // Story: Jonathon's parent agent can restart without replaying a pending runtime steer that still has a durable source row
  // Asked: 2026-12-10 · Source: epic "Silent agent turns stop instead of spinning" final test brief (S5 root cause)
  // Catches: steerPending and parentInputWait surviving a thread snapshot after their runtime callback is lost
  it('does not persist runtime-only pending steer ownership or wait metadata', async() => {
    const { saveThreadState } = await import('../../../nodes/ThreadStateStore');
    const state: any = {
      messages: [{
        id: 'pending-system-steer', role: 'user', content: 'manager update',
        metadata: {
          source: 'orchestrator_job_message', inputSource: 'system', steerPending: true,
          parentInputWait: [{ kind: 'orchestrator', threadId: 'one', inputId: 'job-message-1', queuedAtMs: 1, deferredAtMs: 2 }],
        },
      }],
      metadata: { threadId: 'one', options: {} },
    };

    await saveThreadState(state);

    expect(snapshots.save.mock.calls.at(-1)?.[0].messages[0]).toMatchObject({
      content: 'manager update',
      metadata: { source: 'orchestrator_job_message', inputSource: 'system' },
    });
    expect(snapshots.save.mock.calls.at(-1)?.[0].messages[0].metadata).not.toHaveProperty('steerPending');
    expect(snapshots.save.mock.calls.at(-1)?.[0].messages[0].metadata).not.toHaveProperty('parentInputWait');
    expect(state.messages[0].metadata.steerPending).toBe(true);
    expect(state.messages[0].metadata.parentInputWait).toHaveLength(1);
  });

});
