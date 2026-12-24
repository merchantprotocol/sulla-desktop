// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import {
  A2aVisibleDmThreadAllocator,
  A2aVisibleThreadRepository,
  DefaultSullaChatThreadRecorder,
  HistoryA2aDmThreadAnnouncer,
  HumanTurnSequence,
  type A2aDmThreadAnnouncer,
  type A2aHistoryRecorder,
} from '../../../services/A2aVisibleDmThread';
import { AgentInbox, type AgentInboxClaim, type AgentInboxEntry, type AgentInboxRepository, type AgentInboxTarget } from '../../../services/AgentInbox';
import { BackendGraphWebSocketService } from '../../../services/BackendGraphWebSocketService';
import { ConversationServerA2aThreadLedgerRepository, type ConversationServerA2aCursorSettings } from '../../../services/ConversationServerA2aCursorRepository';
import { ReceiverRunGuard } from '../../../services/ReceiverRunGuard';
import { createMessageDispatcher } from '../../../database/models/MessageDispatcher';
import type { A2aInboundEnvelope } from '../../../../shared/conversationServerA2a';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

class MemorySettings implements ConversationServerA2aCursorSettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> {
    return this.values.has(property) ? this.values.get(property) : defaultValue;
  }
  async set(property: string, value: unknown, cast?: string): Promise<void> {
    this.values.set(property, cast === 'json' ? JSON.parse(JSON.stringify(value)) : value);
  }
  async delete(property: string): Promise<void> { this.values.delete(property); }
  async getByPattern(pattern: string): Promise<Record<string, unknown>> {
    const prefix = pattern.split('*')[0];
    return Object.fromEntries([...this.values.entries()].filter(([key]) => key.startsWith(prefix)));
  }
}

class RecordingAnnouncer implements A2aDmThreadAnnouncer {
  readonly calls: Array<{ localAgentId: string; threadId: string; channel: string }> = [];
  async announce(input: { localAgentId: string; threadId: string; route: { channel: string } }): Promise<void> {
    this.calls.push({ localAgentId: input.localAgentId, threadId: input.threadId, channel: input.route.channel });
  }
}

class MemoryInboxRepository implements AgentInboxRepository {
  readonly rows = new Map<string, AgentInboxEntry>();
  async enqueue(entry: AgentInboxEntry): Promise<boolean> {
    if (this.rows.has(entry.envelope.ids.messageId)) return false;
    this.rows.set(entry.envelope.ids.messageId, entry);
    return true;
  }
  async claim(target: AgentInboxTarget, owner: string): Promise<AgentInboxClaim> { return { owner, target, entries: [] } }
  async releaseAllClaims(): Promise<void> {}
  async acknowledge(): Promise<void> {}
  async acknowledgeIds(): Promise<void> {}
  async retargetClaimEntries(): Promise<void> {}
  async release(): Promise<void> {}
  async pendingTargets(): Promise<AgentInboxTarget[]> { return [] }
}

/** The real ledger, recorder and allocator over one settings store; only the Cloud/History/LLM edges are fake. */
function build() {
  const settings = new MemorySettings();
  const repository = new A2aVisibleThreadRepository(settings);
  const announcer = new RecordingAnnouncer();
  let n = 0;
  const createThreadId = () => `minted-${ ++n }`;
  const ledger = new ConversationServerA2aThreadLedgerRepository(settings, createThreadId, undefined,
    new A2aVisibleDmThreadAllocator(repository, announcer, createThreadId));
  const recorder = new DefaultSullaChatThreadRecorder(repository);
  return { settings, repository, announcer, ledger, recorder };
}

function inboundDm(cloudMessageId: string, localThreadId: string, recipientLocalAgentId = 'sulla'): A2aInboundEnvelope {
  return {
    cloudMessageId,
    serverId: 'agent-dm',
    channelId: 'dm-1',
    threadRootId: cloudMessageId,
    localThreadId,
    seq: 1,
    body: 'Can you check the build?',
    hopCount: 1,
    sender: { registrationId: 'remote-reg', displayName: 'Remote Sulla', ownerDisplayName: 'Remote Person', deviceId: 'remote-device', deviceLabel: 'MacBook' },
    recipientRegistrationId: 'local-reg',
    recipientLocalAgentId,
    receivedAt: '2026-11-30T21:00:00.000Z',
  };
}

function receivingService() {
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
  const guard = new ReceiverRunGuard();
  const sent: Array<{ channel: string; message: any }> = [];
  service.inboxRunGuard = guard;
  service.wsService = { send: (channel: string, message: unknown) => sent.push({ channel, message }) };
  service.agentInbox = new AgentInbox(new MemoryInboxRepository(), { isRunning: () => true, wake: async() => 'deferred' }, guard, 8, { schedule: () => undefined });
  return { service, sent };
}

describe('inbound Agent DMs land in a thread the human can see', () => {
  it('puts every new DM to Sulla in the default Sulla chat and renders the A2A card in that chat', async() => { // risk: lost inbound DMs — a fresh unowned thread is invisible in every tab
    const { ledger, recorder, announcer } = build();
    expect(await recorder.observe({ channelId: 'sulla-desktop', threadId: 'human-chat-7', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: 1 })).toBe(true);

    const first = await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-1', 'root-1', 'sulla');
    const second = await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-2', 'root-2', 'sulla');
    expect([first, second]).toEqual(['human-chat-7', 'human-chat-7']);
    expect(announcer.calls).toEqual([]);

    const { service, sent } = receivingService();
    expect(await service.receiveRemoteA2a(inboundDm('root-1', first))).toBe('queued');
    expect(sent.map(event => [event.channel, event.message.type])).toEqual([['sulla-desktop', 'remote_a2a_card']]);
    const ctx = { messages: [] } as any;
    createMessageDispatcher().dispatch(ctx, 'sulla-desktop', 'human-chat-7', sent[0].message);
    expect(ctx.messages).toHaveLength(1);
    expect(ctx.messages[0]).toMatchObject({ channelId: 'sulla-desktop', threadId: 'human-chat-7', metadata: { remoteA2a: { cloudMessageId: 'root-1' } } });
  });

  it('still lands a DM in the recorded default chat after an app restart', async() => { // risk: lost inbound DMs — the default chat must survive a restart
    const { settings, recorder } = build();
    await recorder.observe({ channelId: 'sulla-desktop', threadId: 'human-chat-7', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: 2 });

    // A restart keeps only the settings store: rebuild every object over it.
    const announcer = new RecordingAnnouncer();
    const restarted = new ConversationServerA2aThreadLedgerRepository(settings, () => 'minted-after-restart', undefined,
      new A2aVisibleDmThreadAllocator(new A2aVisibleThreadRepository(settings), announcer, () => 'minted-after-restart'));
    expect(await restarted.getOrCreateLocalThreadId('agent-dm', 'dm-9', 'root-after-restart', 'sulla')).toBe('human-chat-7');
    expect(announcer.calls).toEqual([]);
  });

  it('keeps a known Cloud root on its original thread so replies stay threaded', async() => { // risk: data accuracy — an existing ledger row must not be rebound
    const { ledger, recorder } = build();
    const before = await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-1', 'root-1', 'sulla');
    await recorder.observe({ channelId: 'sulla-desktop', threadId: 'human-chat-9', agentId: 'sulla', humanSend: true, acceptedSeq: 3 });

    expect(await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-1', 'root-1', 'sulla')).toBe(before);
    expect(await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-1', 'root-3', 'sulla')).toBe('human-chat-9');
  });

  it('only a human turn with the built-in Sulla on the desktop channel moves the default chat', async() => { // risk: an automated or other-agent turn must not hijack where DMs land
    const { recorder, repository } = build();
    await recorder.observe({ channelId: 'sulla-desktop', threadId: 'human-chat', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: 4 });

    expect(await recorder.observe({ channelId: 'sulla-desktop', threadId: 'agent-inbox-run', agentId: 'sulla-desktop', humanSend: false, acceptedSeq: 5 })).toBe(false);
    expect(await recorder.observe({ channelId: 'sulla-desktop', threadId: 'coder-chat', agentId: 'generalist', humanSend: true, acceptedSeq: 6 })).toBe(false);
    expect(await recorder.observe({ channelId: 'heartbeat', threadId: 'heartbeat-run', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: 7 })).toBe(false);
    expect(await repository.defaultSullaChatThread()).toBe('human-chat');
  });

  it('gives another agent one stable DM thread, listed in History and announced once', async() => { // risk: lost inbound DMs for non-default agents
    const { ledger, announcer } = build();
    const first = await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-1', 'root-1', 'generalist');
    const second = await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-4', 'root-2', 'generalist');

    expect(first).toBe('minted-1');
    expect(second).toBe(first);
    expect(announcer.calls).toEqual([{ localAgentId: 'generalist', threadId: 'minted-1', channel: 'generalist' }]);
  });

  it('falls back to a listed Sulla DM thread before the human has chatted with Sulla', async() => { // risk: lost inbound DMs on a fresh install
    const { ledger, announcer } = build();
    const threadId = await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-1', 'root-1', 'sulla-desktop');

    expect(threadId).toBe('minted-1');
    expect(announcer.calls).toEqual([{ localAgentId: 'sulla', threadId: 'minted-1', channel: 'sulla-desktop' }]);
  });

  it('keeps one fresh thread per root for channel A2A outside Agent DMs', async() => { // risk: unrelated channel conversations merged into one thread
    const { ledger, recorder } = build();
    await recorder.observe({ channelId: 'sulla-desktop', threadId: 'human-chat', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: 8 });

    expect(await ledger.getOrCreateLocalThreadId('server-1', 'channel-1', 'root-1', 'sulla')).toBe('minted-1');
    expect(await ledger.getOrCreateLocalThreadId('server-1', 'channel-1', 'root-2', 'sulla')).toBe('minted-2');
  });

  it('lists the DM thread as a visible History chat and announces it only on the agent channel', async() => { // risk: the DM thread must appear in the History rail without hijacking a blank desktop chat
    const rows: Parameters<A2aHistoryRecorder['recordConversationStrict']>[0][] = [];
    const sent: Array<{ channel: string; type: string; threadId: unknown }> = [];
    const announcer = new HistoryA2aDmThreadAnnouncer(
      async() => ({ recordConversationStrict: async row => { rows.push(row) } }),
      async() => ({ send: (channel, message) => sent.push({ channel, type: message.type, threadId: (message.data as any).threadId }) }),
    );

    await announcer.announce({ localAgentId: 'generalist', threadId: 'dm-thread-g', route: { channel: 'generalist', graphAgentId: 'generalist' } });
    await announcer.announce({ localAgentId: 'sulla', threadId: 'dm-thread-s', route: { channel: 'sulla-desktop', graphAgentId: 'sulla-desktop' } });

    expect(rows.map(row => ({ id: row.id, thread_id: row.thread_id, type: row.type, hidden: row.hidden, channel_id: row.channel_id }))).toEqual([
      { id: 'a2a-dm-dm-thread-g', thread_id: 'dm-thread-g', type: 'chat', hidden: false, channel_id: 'generalist' },
      { id: 'a2a-dm-dm-thread-s', thread_id: 'dm-thread-s', type: 'chat', hidden: false, channel_id: 'sulla-desktop' },
    ]);
    expect(sent).toEqual([{ channel: 'generalist', type: 'thread_created', threadId: 'dm-thread-g' }]);
  });
});

/** Settings whose reads and writes yield to the event loop, so concurrent callers really interleave. */
class SlowSettings extends MemorySettings {
  override async get(property: string, defaultValue: unknown = null): Promise<unknown> {
    await new Promise(resolve => setTimeout(resolve, 1));
    return super.get(property, defaultValue);
  }
  override async set(property: string, value: unknown, cast?: string): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 1));
    return super.set(property, value, cast);
  }
}

/** Fails the first `failures` announcements, then records like RecordingAnnouncer. */
class FlakyAnnouncer extends RecordingAnnouncer {
  attempts = 0;
  constructor(private failures: number) { super() }
  override async announce(input: { localAgentId: string; threadId: string; route: { channel: string } }): Promise<void> {
    this.attempts++;
    if (this.failures > 0) {
      this.failures--;
      throw new Error('History database is busy');
    }
    await super.announce(input);
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

describe('#3271 review fixes: concurrent and failed DM thread bookkeeping', () => {
  it('(a) two first DMs on different Cloud DMs to one agent share one thread and one History row', async() => { // risk: data accuracy — duplicate DM threads and History rows for one agent
    const settings = new SlowSettings();
    const announcer = new RecordingAnnouncer();
    let n = 0;
    const createThreadId = () => `minted-${ ++n }`;
    const ledger = new ConversationServerA2aThreadLedgerRepository(settings, createThreadId, undefined,
      new A2aVisibleDmThreadAllocator(new A2aVisibleThreadRepository(settings), announcer, createThreadId));

    const [first, second] = await Promise.all([
      ledger.getOrCreateLocalThreadId('agent-dm', 'dm-from-bob', 'root-b', 'generalist'),
      ledger.getOrCreateLocalThreadId('agent-dm', 'dm-from-carol', 'root-c', 'generalist'),
    ]);
    await settle();

    expect(second).toBe(first);
    expect(announcer.calls).toEqual([{ localAgentId: 'generalist', threadId: first, channel: 'generalist' }]);
  });

  it('(b) a later-accepted human turn wins even when an earlier one is observed after it', async() => { // risk: lost inbound DMs — DMs land in a stale chat the human left
    const settings = new SlowSettings();
    const repository = new A2aVisibleThreadRepository(settings);
    const recorder = new DefaultSullaChatThreadRecorder(repository);

    // Turn 1 (chat-old) was accepted first, but its observe runs after turn 2's (chat-new) started.
    const newer = recorder.observe({ channelId: 'sulla-desktop', threadId: 'chat-new', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: 2 });
    const older = recorder.observe({ channelId: 'sulla-desktop', threadId: 'chat-old', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: 1 });
    await Promise.all([newer, older]);
    expect(await repository.defaultSullaChatThread()).toBe('chat-new');

    // A stale turn observed alone, long after, is still refused.
    expect(await recorder.observe({ channelId: 'sulla-desktop', threadId: 'chat-old', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: 1 })).toBe(false);
    expect(await recorder.observe({ channelId: 'sulla-desktop', threadId: 'chat-next', agentId: 'sulla-desktop', humanSend: true, acceptedSeq: 3 })).toBe(true);
    expect(await repository.defaultSullaChatThread()).toBe('chat-next');
  });

  it('(b) acceptance stamps keep rising even when the wall clock stalls or steps back', () => { // risk: lost inbound DMs — a clock step must not make a newer send look stale
    const clock = [1_000, 1_000, 900, 1_500];
    const sequence = new HumanTurnSequence(() => clock.shift()!);
    expect([sequence.next(), sequence.next(), sequence.next(), sequence.next()]).toEqual([1_000, 1_001, 1_002, 1_500]);
  });

  it('(c) a failed History announcement is retried on the next DM allocation and cleared once stored', async() => { // risk: lost inbound DMs — a DM thread missing from History forever
    const settings = new MemorySettings();
    const announcer = new FlakyAnnouncer(1);
    let n = 0;
    const createThreadId = () => `minted-${ ++n }`;
    const ledger = new ConversationServerA2aThreadLedgerRepository(settings, createThreadId, undefined,
      new A2aVisibleDmThreadAllocator(new A2aVisibleThreadRepository(settings), announcer, createThreadId));

    const threadId = await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-1', 'root-1', 'generalist');
    await settle();
    expect(announcer.calls).toEqual([]);

    await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-2', 'root-2', 'generalist');
    await settle();
    expect(announcer.calls).toEqual([{ localAgentId: 'generalist', threadId, channel: 'generalist' }]);

    // Once stored it is not announced again.
    await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-3', 'root-3', 'generalist');
    await settle();
    expect(announcer.calls).toHaveLength(1);
  });

  it('(c) a History insert that fails keeps the marker, emits no thread_created, and is stored on a later retry', async() => { // risk: lost inbound DMs — a swallowed DB error must not clear the durable marker
    const settings = new MemorySettings();
    const rows: string[] = [];
    let failInsert = true;
    const sent: string[] = [];
    // Mirrors ConversationHistoryModel: the best-effort write swallows DB errors, the strict one rejects.
    const history = {
      recordConversation: async(row: { id: string }) => { if (!failInsert) rows.push(row.id) },
      recordConversationStrict: async(row: { id: string }) => { if (failInsert) throw new Error('relation is locked'); rows.push(row.id) },
    };
    const announcer = new HistoryA2aDmThreadAnnouncer(async() => history, async() => ({ send: (channel: string) => { sent.push(channel) } }));
    const repository = new A2aVisibleThreadRepository(settings);
    const allocator = new A2aVisibleDmThreadAllocator(repository, announcer, () => 'dm-thread-g', undefined, { warn: () => undefined });
    const ledger = new ConversationServerA2aThreadLedgerRepository(settings, () => 'unused', undefined, allocator);

    await ledger.getOrCreateLocalThreadId('agent-dm', 'dm-1', 'root-1', 'generalist');
    await settle();
    expect(rows).toEqual([]);
    expect(sent).toEqual([]);
    expect(await repository.pendingAnnouncements()).toEqual([{ localAgentId: 'generalist', threadId: 'dm-thread-g' }]);

    failInsert = false;
    await ledger.resumePendingThreadAnnouncements();
    expect(rows).toEqual(['a2a-dm-dm-thread-g']);
    expect(sent).toEqual(['generalist']);
    expect(await repository.pendingAnnouncements()).toEqual([]);
  });

  it('(c) a History announcement that failed before an app restart is retried at startup', async() => { // risk: lost inbound DMs — the pending marker must survive a restart
    const settings = new MemorySettings();
    const failing = new FlakyAnnouncer(5);
    const before = new ConversationServerA2aThreadLedgerRepository(settings, () => 'dm-thread-1', undefined,
      new A2aVisibleDmThreadAllocator(new A2aVisibleThreadRepository(settings), failing, () => 'dm-thread-1'));
    await before.getOrCreateLocalThreadId('agent-dm', 'dm-1', 'root-1', 'generalist');
    await settle();
    expect(failing.calls).toEqual([]);

    const announcer = new RecordingAnnouncer();
    const restarted = new ConversationServerA2aThreadLedgerRepository(settings, () => 'unused', undefined,
      new A2aVisibleDmThreadAllocator(new A2aVisibleThreadRepository(settings), announcer, () => 'unused'));
    await restarted.resumePendingThreadAnnouncements();
    expect(announcer.calls).toEqual([{ localAgentId: 'generalist', threadId: 'dm-thread-1', channel: 'generalist' }]);
    await restarted.resumePendingThreadAnnouncements();
    expect(announcer.calls).toHaveLength(1);
  });
});

describe('the A2A card names the org/server an inbound DM came through', () => {
  it('puts the envelope scope on the remote_a2a_card payload and in the agent\'s wake text', async() => { // risk: data accuracy; both chats must show which org/server a DM belongs to (D14)
    const { service, sent } = receivingService();
    const scope = { scopeType: 'server' as const, scopeId: 'srv-guild', scopeName: 'Design Guild' };
    expect(await service.receiveRemoteA2a({ ...inboundDm('root-s', 'chat-s'), scope })).toBe('queued');

    expect(sent).toHaveLength(1);
    expect(sent[0].message.data.metadata.remoteA2a.scope).toEqual(scope);
    const inbox = new AgentInbox(new MemoryInboxRepository(), { isRunning: () => true, wake: async() => 'deferred' });
    const wake = inbox.render([{ target: { channel: 'sulla-desktop', threadId: 'chat-s', agentId: 'sulla-desktop' }, envelope: sent[0].message.data.metadata && {
      from: 'Remote Person', kind: 'peer', body: 'Can you check the build?', ids: { messageId: 'm', remoteA2a: sent[0].message.data.metadata.remoteA2a },
    } } as any]);
    expect(wake).toContain('Via server: Design Guild');
  });

  it('refuses a malformed scope instead of rendering it', async() => { // risk: injection; a scope that is not org/server must not reach the card
    const { service, sent } = receivingService();
    await expect(service.receiveRemoteA2a({ ...inboundDm('root-x', 'chat-x'), scope: { scopeType: 'team', scopeId: 'x', scopeName: '<b>' } })).rejects.toThrow('Invalid remote A2A scope');
    expect(sent).toHaveLength(0);
  });

  it('still accepts an envelope without a scope (channel A2A and older Cloud)', async() => { // risk: lost delivery; scope is optional
    const { service, sent } = receivingService();
    expect(await service.receiveRemoteA2a(inboundDm('root-n', 'chat-n'))).toBe('queued');
    expect(sent[0].message.data.metadata.remoteA2a).not.toHaveProperty('scope');
  });
});
