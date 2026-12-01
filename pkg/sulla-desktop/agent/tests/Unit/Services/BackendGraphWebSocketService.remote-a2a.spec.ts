// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { AgentInbox, type AgentInboxClaim, type AgentInboxDeliveryReceipt, type AgentInboxEntry, type AgentInboxRepository, type AgentInboxScheduler, type AgentInboxTarget } from '../../../services/AgentInbox';
import { BackendGraphWebSocketService } from '../../../services/BackendGraphWebSocketService';
import { GraphRegistry } from '../../../services/GraphRegistry';
import { ReceiverRunGuard } from '../../../services/ReceiverRunGuard';
import type { A2aInboundEnvelope } from '../../../../shared/conversationServerA2a';
import { createMessageDispatcher } from '../../../database/models/MessageDispatcher';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

class MemoryInboxRepository implements AgentInboxRepository {
  readonly rows = new Map<string, { entry: AgentInboxEntry; delivered: boolean; owner?: string }>();
  async enqueue(entry: AgentInboxEntry): Promise<boolean> {
    const id = entry.envelope.ids.messageId;
    if (this.rows.has(id)) return false;
    this.rows.set(id, { entry, delivered: false });
    return true;
  }
  async claim(target: AgentInboxTarget, owner: string): Promise<AgentInboxClaim> {
    const entries: AgentInboxEntry[] = [];
    for (const row of this.rows.values()) {
      if (row.delivered || row.owner || row.entry.target.channel !== target.channel || row.entry.target.threadId !== target.threadId) continue;
      row.owner = owner;
      entries.push(row.entry);
    }
    return { owner, target, entries };
  }
  async renew(): Promise<void> {}
  async acknowledge(claim: AgentInboxClaim): Promise<void> {
    for (const entry of claim.entries) {
      const row = this.rows.get(entry.envelope.ids.messageId);
      if (row?.owner === claim.owner) row.delivered = true;
    }
  }
  async acknowledgeIds(target: AgentInboxTarget, messageIds: string[]): Promise<void> {
    for (const messageId of messageIds) {
      const row = this.rows.get(messageId);
      if (row?.entry.target.channel === target.channel && row.entry.target.threadId === target.threadId) row.delivered = true;
    }
  }
  async retargetClaimEntries(claim: AgentInboxClaim, entries: AgentInboxEntry[]): Promise<void> {
    for (const entry of entries) {
      const row = this.rows.get(entry.envelope.ids.messageId);
      if (!row || row.owner !== claim.owner || row.delivered) throw new Error('Cannot retarget an unclaimed inbox row');
      row.entry = { ...row.entry, target: entry.target };
    }
  }
  async release(claim: AgentInboxClaim): Promise<void> {
    for (const entry of claim.entries) {
      const row = this.rows.get(entry.envelope.ids.messageId);
      if (row?.owner === claim.owner) delete row.owner;
    }
  }
  async pendingTargets(): Promise<AgentInboxTarget[]> {
    return [...this.rows.values()].filter(row => !row.delivered && !row.owner).map(row => row.entry.target);
  }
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
  localThreadId: 'remote-thread-1',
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
  const guard = new ReceiverRunGuard();
  service.inboxRunGuard = guard;
  service.wsService = { send: vi.fn() };
  service.agentInbox = new AgentInbox(repository, delivery, guard, 8, 30_000, scheduler);
  service.inboxReceiverResolver = {
    resolve: async(channel: string) => ({ channel, agentId: channel }),
  };
  return { service, repository, scheduler };
}

function createIdleDispatchService(repository = new MemoryInboxRepository()) {
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
  const scheduler = new ManualScheduler();
  const guard = new ReceiverRunGuard();
  // Capture private dispatch arguments, including the separately claimed answer input.
  const dispatchToAgent = vi.fn(async(
    _channelId: string, _triggerType: string, _message: string, _threadId?: string, _scopedWorkflowId?: string, _overrideAgentId?: string,
    _inputSource?: string, _metadata?: unknown, _decisionInputs?: unknown,
  ): Promise<AgentInboxDeliveryReceipt> => 'accepted');
  service.inboxRunGuard = guard;
  service.wsService = { send: vi.fn() };
  service.activeAborts = new Map();
  service.deliveringDecisionThreads = new Set<string>();
  service.dispatchToAgent = dispatchToAgent;
  service.agentInbox = new AgentInbox(repository, {
    isRunning: target => guard.isActive(target) || service.inboxThread(target) !== undefined,
    wake: async(target, batch, entries, context) => service.wakeInbox(target, batch, entries, context),
  }, guard, 8, 30_000, scheduler);
  service.inboxReceiverResolver = { resolve: vi.fn(async() => { throw new Error('A2A must not resolve a bare agent name'); }) };
  return { service, repository, scheduler, guard, dispatchToAgent };
}

describe('BackendGraphWebSocketService inbox wake reservation', () => {
  const target = { channel: 'local-agent', threadId: 'remote-thread-1', agentId: 'local-agent' };
  const answer: AgentInboxEntry = {
    target: { ...target, agentId: 'asking-agent' },
    envelope: { from: 'human', kind: 'human', body: 'Proceed with option B', ids: { messageId: 'decision-answer:q1', answerAttempt: 'attempt-1' } as AgentInboxEntry['envelope']['ids'] },
  };

  it.each([false, true])('wakes the idle asker once and drains any remote row separately (mixed remote batch: %s)', async(mixed) => {
    // risk: a saved answer never wakes its asker, or wakes a different agent on the same channel
    const { service, repository, guard, dispatchToAgent } = createIdleDispatchService();
    const remote = inbound('mixed-remote');
    if (mixed) {
      await repository.enqueue({
        target,
        envelope: { from: remote.sender.ownerDisplayName, kind: 'peer', body: remote.body, ids: { messageId: 'cloud-a2a:mixed-remote', remoteA2a: remote } },
      });
    }
    await repository.enqueue(answer);

    expect(await service.agentInbox.flush(target)).toBe(1);
    expect(dispatchToAgent).toHaveBeenCalledTimes(1);
    const answerDispatch = dispatchToAgent.mock.calls[0];
    expect(answerDispatch[0]).toBe(target.channel);
    expect(answerDispatch[2]).toBe('');
    expect(answerDispatch[8]).toEqual([expect.objectContaining({ id: 'decision-answer:q1', body: expect.stringContaining(answer.envelope.body) })]);
    expect(answerDispatch[3]).toBe(target.threadId);
    expect(answerDispatch[5]).toBe(answer.target.agentId);
    expect(await repository.pendingTargets()).toEqual(mixed ? [target] : []);
    expect(guard.isActive(target)).toBe(false);

    if (mixed) {
      expect(await service.agentInbox.flush(target)).toBe(1);
      const remoteDispatch = dispatchToAgent.mock.calls[1];
      expect(remoteDispatch[2]).toContain(remote.body);
      expect(remoteDispatch[2]).not.toContain(answer.envelope.body);
      expect(remoteDispatch[3]).toBe(target.threadId);
      expect(remoteDispatch[5]).toBe(target.agentId);
      expect(remoteDispatch[7]).toMatchObject({ remoteA2a: remote, inboxMessageIds: ['cloud-a2a:mixed-remote'] });
      expect(remoteDispatch[8]).toBeUndefined();
    }
    expect(await service.agentInbox.flush(target)).toBe(0);
    expect(dispatchToAgent).toHaveBeenCalledTimes(mixed ? 2 : 1);
    expect(await repository.pendingTargets()).toEqual([]);
    expect(guard.isActive(target)).toBe(false);
  });

  it('keeps an answer queued and refuses an unowned peer wake during a competing reservation', async() => {
    // risk: relaxing the self-reservation check admits a concurrent turn on another flush's lease
    const { service, repository, guard, dispatchToAgent } = createIdleDispatchService();
    const competitor = guard.tryReserve(target)!;
    await repository.enqueue(answer);
    const peer: AgentInboxEntry = {
      target,
      envelope: { from: 'peer-agent', kind: 'peer', body: 'Status update', ids: { messageId: 'peer:q1' } },
    };

    expect(await service.agentInbox.flush(target)).toBe(0);
    expect(await service.agentInbox.receive(peer)).toBe('queued');
    expect(dispatchToAgent).not.toHaveBeenCalled();
    expect(await repository.pendingTargets()).toEqual([answer.target, target]);
    expect(guard.isActive(target)).toBe(true);

    competitor.release();
  });

  it.each(['active graph', 'delegated run'] as const)('releases the inbox claim without waking over an %s', async(owner) => {
    // risk: a graph starts after the inbox reserves; the answer must not race that graph
    const { service, repository, guard, dispatchToAgent } = createIdleDispatchService();
    await repository.enqueue(answer);
    const claim = repository.claim.bind(repository);
    const registryGet = GraphRegistry.get.bind(GraphRegistry);
    const graph = vi.spyOn(GraphRegistry, 'get');
    vi.spyOn(repository, 'claim').mockImplementationOnce(async(receiver, leaseOwner) => {
      const claimed = await claim(receiver, leaseOwner);
      if (owner === 'active graph') service.activeAborts.set(service.abortKey(target.channel, target.threadId), new AbortController());
      else graph.mockImplementation(threadId => threadId === target.threadId
        ? { state: { metadata: { delegatedRunActive: true } } } as ReturnType<typeof GraphRegistry.get>
        : registryGet(threadId));
      return claimed;
    });
    try {
      expect(await service.agentInbox.flush(target)).toBe(0);
      expect(dispatchToAgent).not.toHaveBeenCalled();
      expect(await repository.pendingTargets()).toEqual([answer.target]);
      expect(guard.isActive(target)).toBe(false);
    } finally {
      graph.mockRestore();
    }
    service.activeAborts.clear();
    expect(await service.agentInbox.flush(target)).toBe(1);
    expect(dispatchToAgent).toHaveBeenCalledTimes(1);
  });
});

describe('BackendGraphWebSocketService.receiveRemoteA2a', () => {
  it('enqueues exactly once under a namespaced Cloud id and keeps the Cloud thread isolated', async() => { // risk: duplicate IDs from other inbox message kinds or delivery to the wrong local chat
    const { service, repository, scheduler } = createService();

    const first = await service.receiveRemoteA2a(inbound());
    const retry = await service.receiveRemoteA2a(inbound());

    expect(first).toBe('queued');
    expect(retry).toBe('duplicate');
    expect(repository.rows.size).toBe(1);
    const stored = repository.rows.get('cloud-a2a:cloud-id-1')!;
    expect(stored.entry.target).toMatchObject({ channel: 'local-agent', threadId: 'remote-thread-1', agentId: 'local-agent' });
    expect(stored.entry.envelope.ids.messageId).toBe('cloud-a2a:cloud-id-1');
    expect(stored.entry.envelope.ids.remoteA2a).toMatchObject({ cloudMessageId: 'cloud-id-1', recipientLocalAgentId: 'local-agent', localThreadId: 'remote-thread-1' });
    expect(scheduler.callbacks).toHaveLength(1);
  });

  it('durably enqueues then emits one dedicated card event that dispatches to the addressed thread', async() => { // risk: data accuracy and prompt provenance; remote cards must appear once in the intended local chat only after durable enqueue
    const { service, repository } = createService();
    const sent: Array<{ channel: string; message: any }> = [];
    service.wsService = { send: (channel: string, message: unknown) => sent.push({ channel, message }) };

    expect(await service.receiveRemoteA2a(inbound())).toBe('queued');
    expect(repository.rows.has('cloud-a2a:cloud-id-1')).toBe(true);
    expect(await service.receiveRemoteA2a(inbound())).toBe('duplicate');
    expect(sent).toHaveLength(1);
    expect(sent[0].channel).toBe('local-agent');
    expect(sent[0].message).toMatchObject({
      type: 'remote_a2a_card',
      data: { threadId: 'remote-thread-1', metadata: { remoteA2a: { cloudMessageId: 'cloud-id-1' } } },
    });

    const context = { messages: [] } as any;
    createMessageDispatcher().dispatch(context, 'local-agent', 'default-thread', sent[0].message);

    expect(context.messages).toHaveLength(1);
    expect(context.messages[0]).toMatchObject({
      channelId: 'local-agent', threadId: 'remote-thread-1', role: 'system', content: '',
      metadata: { remoteA2a: { cloudMessageId: 'cloud-id-1', recipientLocalAgentId: 'local-agent' } },
    });
  });

  it('rejects invalid local-agent routing instead of enqueuing an arbitrary remote target', async() => { // risk: remote-controlled local channel injection
    const { service, repository } = createService();

    await expect(service.receiveRemoteA2a({ ...inbound(), recipientLocalAgentId: '../heartbeat' })).rejects.toThrow('Invalid remote A2A message envelope');

    expect(repository.rows.size).toBe(0);
  });

  it('uses a separate stop namespace and persists the local thread with structured stop metadata', async() => { // risk: stop notice collides with inbox IDs or appears in the wrong local thread
    const { service, repository } = createService();
    const sent: Array<{ channel: string; message: any }> = [];
    service.wsService = { send: (channel: string, message: unknown) => sent.push({ channel, message }) };

    await service.receiveRemoteA2a({
      serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1', localThreadId: 'remote-thread-1',
      maxHops: 10, cloudMessageId: 'cloud-stop-1', localAgentId: 'local-agent',
    });

    const stored = repository.rows.get('cloud-a2a-stop:cloud-stop-1:local-agent')!;
    expect(stored.entry.target).toMatchObject({ channel: 'local-agent', threadId: 'remote-thread-1' });
    expect(stored.entry.envelope.ids.remoteA2aStop).toEqual({
      serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1', maxHops: 10, cloudMessageId: 'cloud-stop-1',
    });
    expect(stored.entry.envelope.ids.messageId).toBe('cloud-a2a-stop:cloud-stop-1:local-agent');
    expect(sent).toHaveLength(1);
    expect(sent[0].channel).toBe('local-agent');
    expect(sent[0].message).toMatchObject({
      type: 'remote_a2a_card',
      data: { threadId: 'remote-thread-1', metadata: { remoteA2aStop: { cloudMessageId: 'cloud-stop-1', maxHops: 10 } } },
    });
    const context = { messages: [] } as any;
    createMessageDispatcher().dispatch(context, 'local-agent', 'default-thread', sent[0].message);
    expect(context.messages).toMatchObject([{
      channelId: 'local-agent', threadId: 'remote-thread-1', role: 'system', content: '',
      metadata: { remoteA2aStop: { cloudMessageId: 'cloud-stop-1', maxHops: 10 } },
    }]);

    await service.receiveRemoteA2a({
      serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1', localThreadId: 'remote-thread-2',
      maxHops: 10, cloudMessageId: 'cloud-stop-1', localAgentId: 'local-agent-b',
    });
    expect(repository.rows.get('cloud-a2a-stop:cloud-stop-1:local-agent-b')?.entry.target).toMatchObject({
      channel: 'local-agent-b', threadId: 'remote-thread-2',
    });
  });

  it('surfaces a permanent skip as a durable local inbox notice in the explicit A2A thread', async() => { // risk: poison-message skips advance silently with no visible local explanation
    const { service, repository } = createService();

    await service.surfaceRemoteA2aSkipNotice({
      cloudMessageId: 'poison-1', serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1',
      localThreadId: 'remote-thread-1', localAgentId: 'local-agent', seq: 7, reason: 'Remote sender metadata was malformed.',
    });

    const stored = repository.rows.get('cloud-a2a-skip:server-1:channel-1:poison-1:local-agent')!;
    expect(stored.entry.target).toMatchObject({ channel: 'local-agent', threadId: 'remote-thread-1' });
    expect(stored.entry.envelope.body).toContain('sequence 7 was skipped');
    expect(stored.entry.envelope.body).toContain('Remote sender metadata was malformed.');

    await service.surfaceRemoteA2aSkipNotice({
      cloudMessageId: 'poison-1', serverId: 'server-1', channelId: 'channel-2', threadRootId: 'root-2',
      localThreadId: 'remote-thread-2', localAgentId: 'local-agent', seq: 7, reason: 'same Cloud id in another channel',
    });
    expect(repository.rows.get('cloud-a2a-skip:server-1:channel-2:poison-1:local-agent')?.entry.target).toMatchObject({
      channel: 'local-agent', threadId: 'remote-thread-2',
    });
  });

  it('drives receiveRemoteA2a through AgentInbox.flush and dispatches an idle agent despite its own reservation', async() => { // risk: reserved inboxRunGuard makes remote delivery defer forever
    const { service, repository, dispatchToAgent, guard } = createIdleDispatchService();

    expect(await service.receiveRemoteA2a(inbound())).toBe('queued');
    const target: AgentInboxTarget = { channel: 'local-agent', threadId: 'remote-thread-1', agentId: 'local-agent' };
    expect(guard.isActive(target)).toBe(false);
    expect(await service.agentInbox.flush(target)).toBe(1);

    expect(dispatchToAgent).toHaveBeenCalledTimes(1);
    expect(dispatchToAgent.mock.calls[0][0]).toBe('local-agent');
    expect(dispatchToAgent.mock.calls[0][3]).toBe('remote-thread-1');
    expect(dispatchToAgent.mock.calls[0][5]).toBe('local-agent');
    expect(repository.rows.get('cloud-a2a:cloud-id-1')?.delivered).toBe(true);
  });

  it('dispatches a poison skip notice and the next remote message from one idle-thread flush', async() => { // risk: a skip notice blocks later messages in the same Cloud thread
    const { service, repository, dispatchToAgent } = createIdleDispatchService();
    const target: AgentInboxTarget = { channel: 'local-agent', threadId: 'remote-thread-1', agentId: 'local-agent' };

    await service.surfaceRemoteA2aSkipNotice({
      cloudMessageId: 'poison-1', serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-1',
      localThreadId: 'remote-thread-1', localAgentId: 'local-agent', seq: 7, reason: 'invalid sender metadata',
    });
    await service.receiveRemoteA2a({ ...inbound('valid-after-poison'), body: 'valid-after-poison' });

    expect(await service.agentInbox.flush(target)).toBe(2);

    expect(dispatchToAgent).toHaveBeenCalledTimes(2);
    expect(dispatchToAgent.mock.calls[0][3]).toBe('remote-thread-1');
    expect(dispatchToAgent.mock.calls[0][2]).toContain('REMOTE A2A DELIVERY NOTICE');
    expect(dispatchToAgent.mock.calls[1][3]).toBe('remote-thread-1');
    expect(dispatchToAgent.mock.calls[1][2]).toContain('valid-after-poison');
    expect(repository.rows.get('cloud-a2a-skip:server-1:channel-1:poison-1:local-agent')?.delivered).toBe(true);
    expect(repository.rows.get('cloud-a2a:valid-after-poison')?.delivered).toBe(true);
  });

  it('delivers a message for the registered sulla agent once into the default Sulla chat (channel and graph sulla-desktop)', async() => {
    // risk: lost inbound DMs; `sulla` is not a chat channel, so the default chat would never see the message or answer it
    const { service, repository, dispatchToAgent } = createIdleDispatchService();
    const sent: Array<{ channel: string; message: any }> = [];
    service.wsService = { send: (channel: string, message: unknown) => sent.push({ channel, message }) };
    const toSulla = { ...inbound('dm-to-sulla'), recipientLocalAgentId: 'sulla', localThreadId: 'default-chat-thread' };

    expect(await service.receiveRemoteA2a(toSulla)).toBe('queued');
    expect(await service.receiveRemoteA2a(toSulla)).toBe('duplicate');

    const stored = repository.rows.get('cloud-a2a:dm-to-sulla')!;
    expect(stored.entry.target).toEqual({ channel: 'sulla-desktop', threadId: 'default-chat-thread', agentId: 'sulla-desktop' });
    expect(sent.map(event => event.channel)).toEqual(['sulla-desktop']);
    expect(await service.agentInbox.flush(stored.entry.target)).toBe(1);
    expect(await service.agentInbox.flush(stored.entry.target)).toBe(0);
    expect(dispatchToAgent).toHaveBeenCalledTimes(1);
    const [channel, triggerType, body, threadId, , agentId] = dispatchToAgent.mock.calls[0];
    expect({ channel, triggerType, threadId, agentId }).toEqual({ channel: 'sulla-desktop', triggerType: 'sulla-desktop', threadId: 'default-chat-thread', agentId: 'sulla-desktop' });
    expect(body).toContain('root-1');
    expect(repository.rows.get('cloud-a2a:dm-to-sulla')?.delivered).toBe(true);
  });

  it('replays a persisted legacy sulla-channel DM to the default chat without changing its dedupe id', async() => { // risk: an undelivered pre-upgrade DM must survive catch-up dedupe and still reach Sulla
    const { service, repository, dispatchToAgent } = createIdleDispatchService();
    const remote = { ...inbound('dm-before-upgrade'), recipientLocalAgentId: 'sulla', localThreadId: 'default-chat-thread' };
    const messageId = 'cloud-a2a:dm-before-upgrade';
    await repository.enqueue({
      target: { channel: 'sulla', threadId: 'default-chat-thread', agentId: 'sulla' },
      envelope: {
        from: remote.sender.ownerDisplayName,
        kind: 'peer',
        body: remote.body,
        senderLabel: remote.sender.displayName,
        ids: { messageId, remoteA2a: remote },
      },
    });
    expect(repository.rows.get(messageId)?.entry.target).toEqual({ channel: 'sulla', threadId: 'default-chat-thread', agentId: 'sulla' });
    expect(repository.rows.get(messageId)?.delivered).toBe(false);

    expect(await service.receiveRemoteA2a(remote)).toBe('duplicate');
    expect(await service.agentInbox.replayPending()).toBe(1);
    expect(await service.receiveRemoteA2a(remote)).toBe('duplicate');

    expect(dispatchToAgent).toHaveBeenCalledTimes(1);
    expect(dispatchToAgent.mock.calls[0][0]).toBe('sulla-desktop');
    expect(dispatchToAgent.mock.calls[0][5]).toBe('sulla-desktop');
    expect(repository.rows.get(messageId)?.entry).toMatchObject({
      target: { channel: 'sulla-desktop', threadId: 'default-chat-thread', agentId: 'sulla-desktop' },
      envelope: { ids: { messageId } },
    });
    expect(repository.rows.get(messageId)?.delivered).toBe(true);
  });

  it('replays a persisted legacy sulla-channel stop notice to the default chat and leaves other agents\' stop rows alone', async() => {
    // risk: a pre-upgrade hop-limit stop row for Sulla (metadata has no local agent id) is stranded on the retired channel
    const { service, repository, dispatchToAgent } = createIdleDispatchService();
    const remoteA2aStop = { serverId: 'agent-dm', channelId: 'dm-1', threadRootId: 'root-1', maxHops: 10, cloudMessageId: 'stop-before-upgrade' };
    const messageId = 'cloud-a2a-stop:stop-before-upgrade:sulla';
    const otherMessageId = 'cloud-a2a-stop:stop-before-upgrade:builder';
    await repository.enqueue({
      target: { channel: 'sulla', threadId: 'default-chat-thread', agentId: 'sulla' },
      envelope: { from: 'remote-a2a-system', kind: 'peer', body: 'Remote A2A thread stopped after reaching the hop limit of 10.', ids: { messageId, remoteA2aStop } },
    });
    await repository.enqueue({
      target: { channel: 'builder', threadId: 'builder-thread', agentId: 'builder' },
      envelope: { from: 'remote-a2a-system', kind: 'peer', body: 'Remote A2A thread stopped after reaching the hop limit of 10.', ids: { messageId: otherMessageId, remoteA2aStop } },
    });

    expect(await service.agentInbox.replayPending()).toBe(2);

    expect(dispatchToAgent).toHaveBeenCalledTimes(2);
    expect(dispatchToAgent.mock.calls.map(call => [call[0], call[3], call[5]])).toEqual(expect.arrayContaining([
      ['sulla-desktop', 'default-chat-thread', 'sulla-desktop'],
      ['builder', 'builder-thread', 'builder'],
    ]));
    expect(repository.rows.get(messageId)?.entry.target).toEqual({ channel: 'sulla-desktop', threadId: 'default-chat-thread', agentId: 'sulla-desktop' });
    expect(repository.rows.get(messageId)?.delivered).toBe(true);
    expect(repository.rows.get(otherMessageId)?.entry.target).toEqual({ channel: 'builder', threadId: 'builder-thread', agentId: 'builder' });
  });

  it('defers a legacy sulla-channel replay while the default chat run guard is held, then delivers it exactly once', async() => {
    // risk: a legacy replay bypassing the default chat's run guard starts a second graph on the same thread
    const { service, repository, scheduler, guard, dispatchToAgent } = createIdleDispatchService();
    const remote = { ...inbound('dm-during-run'), recipientLocalAgentId: 'sulla', localThreadId: 'default-chat-thread' };
    const messageId = 'cloud-a2a:dm-during-run';
    const defaultChat: AgentInboxTarget = { channel: 'sulla-desktop', threadId: 'default-chat-thread', agentId: 'sulla-desktop' };
    await repository.enqueue({
      target: { channel: 'sulla', threadId: 'default-chat-thread', agentId: 'sulla' },
      envelope: { from: remote.sender.ownerDisplayName, kind: 'peer', body: remote.body, senderLabel: remote.sender.displayName, ids: { messageId, remoteA2a: remote } },
    });
    const activeDefaultChatRun = guard.tryReserve(defaultChat)!;

    expect(await service.agentInbox.replayPending()).toBe(0);

    expect(dispatchToAgent).not.toHaveBeenCalled();
    const row = repository.rows.get(messageId)!;
    expect(row.entry.target).toEqual(defaultChat);
    expect(row.delivered).toBe(false);
    expect(row.owner).toBeUndefined();
    expect(scheduler.callbacks).toHaveLength(1);

    activeDefaultChatRun.release();
    scheduler.callbacks.splice(0).forEach(callback => callback());
    await vi.waitFor(() => expect(repository.rows.get(messageId)?.delivered).toBe(true));
    expect(await service.agentInbox.flush(defaultChat)).toBe(0);
    expect(await service.agentInbox.replayPending()).toBe(0);

    expect(dispatchToAgent).toHaveBeenCalledTimes(1);
    expect(dispatchToAgent.mock.calls[0][0]).toBe('sulla-desktop');
    expect(dispatchToAgent.mock.calls[0][3]).toBe('default-chat-thread');
  });

  it('routes stop and skip notices for sulla into the default Sulla chat and leaves other agents on their own channel', async() => {
    // risk: hop-cap and poison notices for the default chat would be invisible; other agents must not be redirected
    const { service, repository } = createService();

    await service.receiveRemoteA2a({
      serverId: 'agent-dm', channelId: 'dm-1', threadRootId: 'root-1', localThreadId: 'default-chat-thread',
      maxHops: 10, cloudMessageId: 'stop-sulla', localAgentId: 'sulla',
    });
    await service.surfaceRemoteA2aSkipNotice({
      cloudMessageId: 'poison-sulla', serverId: 'agent-dm', channelId: 'dm-1', threadRootId: 'root-1',
      localThreadId: 'default-chat-thread', localAgentId: 'sulla', seq: 4, reason: 'malformed',
    });
    await service.receiveRemoteA2a(inbound('to-builder'));

    expect(repository.rows.get('cloud-a2a-stop:stop-sulla:sulla')?.entry.target).toEqual({ channel: 'sulla-desktop', threadId: 'default-chat-thread', agentId: 'sulla-desktop' });
    expect(repository.rows.get('cloud-a2a-skip:agent-dm:dm-1:poison-sulla:sulla')?.entry.target).toEqual({ channel: 'sulla-desktop', threadId: 'default-chat-thread', agentId: 'sulla-desktop' });
    expect(repository.rows.get('cloud-a2a:to-builder')?.entry.target).toEqual({ channel: 'local-agent', threadId: 'remote-thread-1', agentId: 'local-agent' });
  });
});
