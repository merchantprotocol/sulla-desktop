// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: A child's completion that wakes a parked manager is never lost, so the manager reads it.
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), orchestrator message (suspected lost wake)
// Catches: the stillActionable check dropping a wake latched for a completion that is in the transcript but not yet a steer.

import { describe, expect, it, vi } from 'vitest';

import { DeferredStallInput } from '../../../app/Services/DeferredStallInput';
import { AgentJobLifecycleService } from '../../../services/AgentJobLifecycleService';
import { DelegatedPendingInputProbe } from '../../../services/DelegatedPendingInputProbe';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const THREAD = 'thread-latch';
const service = () => new AgentJobLifecycleService({ openChildrenForThread: async() => 1 }, async() => {}, async() => {});
const settled = (p: Promise<void>) => Promise.race([p.then(() => 'woke'), new Promise(r => setTimeout(() => r('still parked'), 40))]);

describe('wake latched for a child completion', () => {
  it('is honoured when the completion has not been read yet (plain unread completion message)', async() => {
    // risk: the completion is queued, its wake is discarded as "stale", and the manager sleeps until a timer or the next event
    const lifecycle = service();
    const state = { messages: [{ role: 'assistant', content: 'launched worker' }] as any[] };
    // ingress: every unread completion is registered when it arrives (injectSteer / appendActionable)
    DeferredStallInput.appendActionable(state, { role: 'user', content: 'child finished', metadata: { source: 'sub_agent_completion', completionEntries: [{ jobId: 'c1', taskIndex: 0 }] } });
    lifecycle.wake(THREAD); // latched: no waiter yet

    expect(await settled(lifecycle.waitForWake(THREAD, undefined, () => new DelegatedPendingInputProbe(state as any).hasUnreadInput()))).toBe('woke');
  });

  it('is dropped once the turn already read the input (the latch really is stale)', async() => {
    // risk: guards the other direction so the fix does not bring back empty wake turns
    const lifecycle = service();
    // a completion already in the transcript that never entered through ingress is history, not unread input
    const state = { messages: [{ role: 'user', content: 'child finished', metadata: { source: 'sub_agent_completion', completionEntries: [{ jobId: 'c1', taskIndex: 0 }] } }] };
    lifecycle.wake(THREAD);
    expect(await settled(lifecycle.waitForWake(THREAD, undefined, () => new DelegatedPendingInputProbe(state as any).hasUnreadInput()))).toBe('still parked');
  });
});
