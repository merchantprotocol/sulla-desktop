// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../../utils/logging', () => ({ default: { perf: { log: () => undefined } } }));
vi.mock('../../../utils/agentLogger', () => ({ frontendGraphLogger: console }));

import type { AgentInboxEntry } from '../../../services/AgentInbox';
import { AgentParentLifecycleStalenessPolicy } from '../../../app/Services/AgentParentLifecycleStalenessPolicy';

function lifecycleEntry(id: string, jobId: string, state = 'blocked'): AgentInboxEntry {
  return {
    target: { channel: 'sulla-desktop', threadId: 'parent-thread' },
    envelope: {
      from: 'sulla-desktop',
      kind: 'parent',
      body: `[Direct child lifecycle notice]\nA child agent entered the ${ state } state.\nReason: ${ state }.\nChild job: ${ jobId }; task: 0; generation: 1.`,
      ids: { messageId: id, jobId, taskIndex: 0, parentLifecycleNotice: true },
    },
  };
}

describe('BackendGraphWebSocketService wakeInboxBatch', () => {
  it('acknowledges accepted entries immediately and stops on deferral without dispatching later entries', async() => {
    // risk: acknowledging only after a whole batch finishes causes already-delivered rows to replay from the beginning on mid-batch deferral.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    const target = { channel: 'sulla-desktop', threadId: 'parent-thread' };
    const entries = [
      lifecycleEntry('m1', 'j1'),
      lifecycleEntry('m2', 'j2'),
      lifecycleEntry('m3', 'j3'),
    ];
    const acknowledged: string[] = [];
    const dispatched: string[] = [];

    service.agentInbox = {
      render: (batch: AgentInboxEntry[]) => batch.map(item => item.envelope.body).join('\n'),
      acknowledgeEntries: vi.fn(async() => { throw new Error('wakeInboxBatch must settle through AgentInbox, not acknowledge directly'); }),
    };
    service.canWakeParentLifecycleNotice = vi.fn(async() => true);
    service.parentLifecycleStaleness = new AgentParentLifecycleStalenessPolicy({
      job: async(jobId: string) => ({ jobId, status: 'running', tasks: [{ status: 'blocked', generation: 1 }] } as any),
    });
    service.inboxThread = vi.fn(() => undefined);
    service.inboxRunGuard = { isActive: () => false };
    service.hasActiveRun = vi.fn(() => false);
    service.decisionThreadOwned = vi.fn(() => false);
    service.cancelLifecycleParentWait = vi.fn(async() => undefined);
    service.dispatchToAgent = vi.fn(async(_ch: string, _tr: string, _msg: string, _th: string, _wf: unknown, _ag: unknown, _src: unknown, meta: any) => {
      const id = meta?.inboxMessageIds?.[0];
      dispatched.push(id);
      return id === 'm2' ? 'deferred' : 'accepted';
    });

    const receipt = await service.wakeInboxBatch(target, 'batch', entries, {
      runGuardReserved: true,
      // AgentInbox's claim session owns acknowledgement; it settles accepted and obsolete rows.
      settleEntry: async(entry: AgentInboxEntry, outcome: string) => {
        if (outcome === 'accepted' || outcome === 'obsolete') acknowledged.push(entry.envelope.ids.messageId);
        return true;
      },
    });

    expect(receipt).toBe('deferred');
    expect(dispatched).toEqual(['m1', 'm2']);
    expect(acknowledged).toEqual(['m1']);
  });

  it('skips and acknowledges obsolete entries in a multi-entry batch without waking the agent', async() => {
    // risk: stale lifecycle notices inside a mixed batch must not start unnecessary LLM turns.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    const target = { channel: 'sulla-desktop', threadId: 'parent-thread' };
    const entries = [
      lifecycleEntry('m-stale', 'done-job', 'parked'),
      lifecycleEntry('m-live', 'live-job', 'blocked'),
    ];
    const acknowledged: string[] = [];
    const dispatched: string[] = [];

    service.agentInbox = {
      render: (batch: AgentInboxEntry[]) => batch.map(item => item.envelope.body).join('\n'),
      acknowledgeEntries: vi.fn(async() => { throw new Error('wakeInboxBatch must settle through AgentInbox, not acknowledge directly'); }),
    };
    service.canWakeParentLifecycleNotice = vi.fn(async() => true);
    service.parentLifecycleStaleness = new AgentParentLifecycleStalenessPolicy({
      job: async(jobId: string) => jobId === 'done-job'
        ? ({ jobId, status: 'completed', tasks: [{ status: 'completed', generation: 1 }] } as any)
        : ({ jobId, status: 'running', tasks: [{ status: 'blocked', generation: 1 }] } as any),
    });
    service.inboxThread = vi.fn(() => undefined);
    service.inboxRunGuard = { isActive: () => false };
    service.hasActiveRun = vi.fn(() => false);
    service.decisionThreadOwned = vi.fn(() => false);
    service.cancelLifecycleParentWait = vi.fn(async() => undefined);
    service.dispatchToAgent = vi.fn(async(_ch: string, _tr: string, _msg: string, _th: string, _wf: unknown, _ag: unknown, _src: unknown, meta: any) => {
      dispatched.push(meta?.inboxMessageIds?.[0]);
      return 'accepted';
    });

    const receipt = await service.wakeInboxBatch(target, 'batch', entries, {
      runGuardReserved: true,
      // AgentInbox's claim session owns acknowledgement; it settles accepted and obsolete rows.
      settleEntry: async(entry: AgentInboxEntry, outcome: string) => {
        if (outcome === 'accepted' || outcome === 'obsolete') acknowledged.push(entry.envelope.ids.messageId);
        return true;
      },
    });

    expect(receipt).toBe('accepted');
    expect(dispatched).toEqual(['m-live']);
    expect(acknowledged).toEqual(['m-stale', 'm-live']);
  });
});
