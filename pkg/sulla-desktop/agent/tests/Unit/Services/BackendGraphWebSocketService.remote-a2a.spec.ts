// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { AgentInbox, type AgentInboxClaim, type AgentInboxDeliveryReceipt, type AgentInboxEntry, type AgentInboxRepository, type AgentInboxScheduler, type AgentInboxTarget } from '../../../services/AgentInbox';
import { BackendGraphWebSocketService } from '../../../services/BackendGraphWebSocketService';
import { ReceiverRunGuard } from '../../../services/ReceiverRunGuard';
import type { A2aInboundEnvelope } from '../../../../shared/conversationServerA2a';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

class MemoryInboxRepository implements AgentInboxRepository {
  readonly rows = new Map<string, AgentInboxEntry>();
  async enqueue(entry: AgentInboxEntry): Promise<boolean> {
    const id = entry.envelope.ids.messageId;
    if (this.rows.has(id)) return false;
    this.rows.set(id, entry);
    return true;
  }
  async claim(target: AgentInboxTarget, owner: string): Promise<AgentInboxClaim> { return { owner, target, entries: [] }; }
  async renew(): Promise<void> {}
  async acknowledge(): Promise<void> {}
  async acknowledgeIds(): Promise<void> {}
  async release(): Promise<void> {}
  async pendingTargets(): Promise<AgentInboxTarget[]> { return []; }
}

class ManualScheduler implements AgentInboxScheduler {
  readonly callbacks: Array<() => void> = [];
  schedule(callback: () => void): void { this.callbacks.push(callback); }
}

const inbound = (cloudMessageId = 'cloud-id-1'): A2aInboundEnvelope => ({
  cloudMessageId,
  serverId: 'server-1',
  channelId: 'channel-1',
  threadRootId: 'root-1',
  seq: 14,
  body: 'remote request',
  hopCount: 2,
  sender: {
    registrationId: 'sender-registration',
    displayName: 'Remote Agent',
    ownerDisplayName: 'Remote Person',
    deviceId: 'remote-device',
    deviceLabel: 'Remote Mac',
  },
  recipientRegistrationId: 'local-registration',
  recipientLocalAgentId: 'local-agent',
  receivedAt: '2026-11-28T20:00:00.000Z',
});

function createService(repository = new MemoryInboxRepository()) {
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
  const scheduler = new ManualScheduler();
  const delivery = {
    isRunning: () => false,
    wake: async(): Promise<AgentInboxDeliveryReceipt> => 'accepted',
  };
  service.agentInbox = new AgentInbox(repository, delivery, new ReceiverRunGuard(), 8, 30_000, scheduler);
  service.inboxReceiverResolver = {
    resolve: async(channel: string) => ({ channel, agentId: channel }),
  };
  return { service, repository, scheduler };
}

describe('BackendGraphWebSocketService.receiveRemoteA2a', () => {
  it('resolves the local agent and enqueues exactly once under the immutable Cloud message id', async() => { // risk: duplicate remote turns or execution on the wrong local agent
    const { service, repository, scheduler } = createService();

    const first = await service.receiveRemoteA2a(inbound());
    const retry = await service.receiveRemoteA2a(inbound());

    expect(first).toBe('queued');
    expect(retry).toBe('duplicate');
    expect(repository.rows.size).toBe(1);
    const stored = repository.rows.get('cloud-id-1')!;
    expect(stored.target).toMatchObject({ channel: 'local-agent', agentId: 'local-agent' });
    expect(stored.envelope.ids.messageId).toBe('cloud-id-1');
    expect(stored.envelope.ids.remoteA2a).toMatchObject({ cloudMessageId: 'cloud-id-1', recipientLocalAgentId: 'local-agent' });
    expect(scheduler.callbacks).toHaveLength(1);
  });

  it('rejects invalid local-agent routing instead of enqueuing an arbitrary remote target', async() => { // risk: a remote registration string routes into an unrelated local channel
    const { service, repository } = createService();

    await expect(service.receiveRemoteA2a({ ...inbound(), recipientLocalAgentId: '../heartbeat' })).rejects.toThrow('Invalid remote A2A message envelope');

    expect(repository.rows.size).toBe(0);
  });

  it('persists a hop-stop notice as the same Cloud id with the explicit stop metadata', async() => { // risk: stop notice disappears or continues an over-limit agent loop
    const { service, repository } = createService();

    await service.receiveRemoteA2a({
      serverId: 'server-1',
      channelId: 'channel-1',
      threadRootId: 'root-1',
      maxHops: 10,
      cloudMessageId: 'cloud-stop-1',
      localAgentId: 'local-agent',
    });

    const stored = repository.rows.get('cloud-stop-1')!;
    expect(stored.envelope.ids.remoteA2aStop).toEqual({
      serverId: 'server-1',
      channelId: 'channel-1',
      threadRootId: 'root-1',
      maxHops: 10,
      cloudMessageId: 'cloud-stop-1',
    });
    expect(stored.envelope.ids.messageId).toBe('cloud-stop-1');
  });
});
