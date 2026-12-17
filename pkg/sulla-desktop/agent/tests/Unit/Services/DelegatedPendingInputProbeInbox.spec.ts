// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: A child's completion that wakes a parked manager is never lost, even when it is still only in the completion inbox.
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), orchestrator message (suspected lost wake, B3 #4062)
// Catches: a latched wake discarded as stale while completions are still queued with no live graph state.

import { describe, expect, it, vi } from 'vitest';

import { AgentJobLifecycleService } from '../../../services/AgentJobLifecycleService';
import { DelegatedPendingInputProbe } from '../../../services/DelegatedPendingInputProbe';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const settled = (p: Promise<void>) => Promise.race([p.then(() => 'woke'), new Promise(r => setTimeout(() => r('still parked'), 40))]);

describe('latched wake with completions still queued in the inbox', () => {
  it('is honoured when the inbox holds completions and the state has nothing unread', async() => {
    // risk: the wake is dropped as stale, the manager sleeps while its child's completion waits in the inbox
    let queued = true;
    const probe = new DelegatedPendingInputProbe({ messages: [] }, { port: { hasQueued: (channel, threadId) => queued && channel === 'chan' && threadId === 'thr' }, channel: 'chan', threadId: 'thr' });
    expect(probe.hasUnreadInput()).toBe(true);

    const lifecycle = new AgentJobLifecycleService({ openChildrenForThread: async() => 1 }, async() => {}, async() => {});
    lifecycle.wake('thr');
    expect(await settled(lifecycle.waitForWake('thr', undefined, () => probe.hasUnreadInput()))).toBe('woke');
    queued = false;
  });

  it('treats the latch as stale once the inbox is empty and nothing is unread', async() => {
    // risk: guards the other direction so empty wake turns do not return
    const probe = new DelegatedPendingInputProbe({ messages: [] }, { port: { hasQueued: () => false }, channel: 'chan', threadId: 'thr' });
    const lifecycle = new AgentJobLifecycleService({ openChildrenForThread: async() => 1 }, async() => {}, async() => {});
    lifecycle.wake('thr');
    expect(await settled(lifecycle.waitForWake('thr', undefined, () => probe.hasUnreadInput()))).toBe('still parked');
  });
});
