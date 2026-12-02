// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import {
  ConversationServersA2aListener,
  type ConversationServersA2aChannelSource,
  type ConversationServersA2aInboundSink,
  type ConversationServersA2aMessage,
  type ConversationServersA2aMessagePage,
  type ConversationServersA2aMessageSource,
  type ConversationServersA2aRegistrationResult,
  type ConversationServersA2aScheduledTask,
  type ConversationServersA2aScheduler,
  type ConversationServersA2aSkipNoticeSink,
} from '../ConversationServersA2aListener';
import {
  ConversationServerA2aCursorRepository,
  ConversationServerA2aDedupeRepository,
  ConversationServerA2aSkipLedgerRepository,
  ConversationServerA2aThreadLedgerRepository,
  type ConversationServerA2aCursorSettings,
} from '../../../agent/services/ConversationServerA2aCursorRepository';
import type { RemoteA2aStopEnvelope } from '../../../agent/services/AgentInbox';

const agentCard = {
  registrationId: 'remote-registration',
  displayName: 'Remote Agent',
  ownerDisplayName: 'Remote Person',
  deviceId: 'remote-device',
  deviceLabel: 'Remote Mac',
};

function message(id: string, seq: number, overrides: Partial<ConversationServersA2aMessage> = {}): ConversationServersA2aMessage {
  return {
    id,
    serverId: 'server-1',
    channelId: 'channel-1',
    seq,
    authorUserId: 'remote-user',
    authorAgentId: agentCard.registrationId,
    kind: 'a2a',
    body: 'hello from remote',
    mentions: [],
    createdAt: '2026-11-28T20:00:00.000Z',
    editedAt: null,
    recipientAgentId: 'local-registration',
    originDeviceId: agentCard.deviceId,
    clientMessageId: `client-${ id }`,
    a2aHopCount: 2,
    threadRootId: id,
    replyCount: 0,
    reactions: [],
    pinnedAt: null,
    agentCard,
    recipient: { registrationId: 'local-registration', displayName: 'Local Agent' },
    systemKind: null,
    maxHops: null,
    ...overrides,
  };
}

/** Verbatim ChannelMessageDto.from Cloud shape, including Cloud's `agentCard` sender block. */
const cloudDtoFixture: ConversationServersA2aMessage = {
  id: 'cloud-dto-1',
  serverId: 'server-1',
  channelId: 'channel-1',
  seq: 1,
  authorUserId: 'cloud-owner-user',
  authorAgentId: 'cloud-sender-registration',
  kind: 'a2a',
  body: 'Cloud DTO fixture',
  mentions: [],
  createdAt: '2026-11-28T20:00:00.000Z',
  editedAt: null,
  threadRootId: null,
  replyCount: 0,
  reactions: [],
  pinnedAt: null,
  agentCard: {
    registrationId: 'cloud-sender-registration',
    displayName: null,
    ownerDisplayName: null,
    deviceId: 'cloud-device-1',
    deviceLabel: null,
  },
  recipientAgentId: 'local-registration',
  originDeviceId: 'cloud-device-1',
  clientMessageId: 'client-cloud-dto-1',
  a2aHopCount: 1,
  systemKind: null,
  maxHops: null,
  recipient: { registrationId: 'local-registration', displayName: 'Local Agent' },
};

/** Verbatim ChannelMessageDto.from Cloud shape for the structured hop-limit system row. */
const cloudHopStopDtoFixture: ConversationServersA2aMessage = {
  id: 'stop-message',
  serverId: 'server-1',
  channelId: 'channel-1',
  seq: 2,
  authorUserId: 'cloud-owner-user',
  authorAgentId: null,
  kind: 'system',
  body: 'Agent conversation stopped: hop limit of 10 reached.',
  mentions: [],
  createdAt: '2026-11-28T20:00:01.000Z',
  editedAt: null,
  threadRootId: 'root-message',
  replyCount: 0,
  reactions: [],
  pinnedAt: null,
  agentCard: null,
  recipientAgentId: null,
  originDeviceId: null,
  clientMessageId: null,
  a2aHopCount: null,
  systemKind: 'a2a_hop_limit',
  maxHops: 10,
  recipient: null,
};

class MemoryCursorSettings implements ConversationServerA2aCursorSettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> {
    return this.values.has(property) ? this.values.get(property) : defaultValue;
  }
  async set(property: string, value: unknown, cast?: string): Promise<void> {
    this.values.set(property, cast === 'json' ? JSON.parse(JSON.stringify(value)) : value);
  }
  async delete(property: string): Promise<void> { this.values.delete(property); }
}

class MessageSourceFake implements ConversationServersA2aMessageSource {
  readonly calls: Array<{ serverId: string; channelId: string; after: number; options: { includeReplies: true; limit: 100 } }> = [];
  constructor(private readonly getPage: (after: number, channelId: string) => ConversationServersA2aMessagePage | Promise<ConversationServersA2aMessagePage>) {}
  async listAfter(serverId: string, channelId: string, after: number, options: { includeReplies: true; limit: 100 }): Promise<ConversationServersA2aMessagePage> {
    this.calls.push({ serverId, channelId, after, options });
    return this.getPage(after, channelId);
  }
}

class ChannelSourceFake implements ConversationServersA2aChannelSource {
  listCalls = 0;
  readonly channelsCalls: string[] = [];
  listFailuresRemaining = 0;
  servers: Array<{ id: string; visibility?: string }> = [{ id: 'server-1', visibility: 'organization' }];
  readonly failedServerIds = new Set<string>();
  extraChannels: Array<{ id: string; kind: string }> = [];
  async list(): Promise<Array<{ id: string; visibility?: string }>> {
    this.listCalls += 1;
    if (this.listFailuresRemaining > 0) {
      this.listFailuresRemaining -= 1;
      throw new Error('Channel discovery unavailable');
    }
    return this.servers;
  }
  async channels(serverId: string): Promise<Array<{ id: string; kind: string }>> {
    this.channelsCalls.push(serverId);
    if (this.failedServerIds.has(serverId)) throw new Error('server was removed');
    return [{ id: 'channel-1', kind: 'a2a' }, { id: 'text-channel-1', kind: 'text' }, ...this.extraChannels];
  }
}

class InboundSinkFake implements ConversationServersA2aInboundSink {
  readonly attempts: Array<Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0]> = [];
  readonly enqueued: Array<Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0]> = [];
  failNext = false;
  async receiveRemoteA2a(envelope: Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0]): Promise<boolean | 'queued' | 'delivered' | 'duplicate'> {
    this.attempts.push(envelope);
    if (this.failNext) {
      this.failNext = false;
      throw new Error('durable inbox unavailable');
    }
    this.enqueued.push(envelope);
    return 'queued';
  }
}

class SkipNoticeFake implements ConversationServersA2aSkipNoticeSink {
  readonly notices: Parameters<ConversationServersA2aSkipNoticeSink['surfaceRemoteA2aSkipNotice']>[0][] = [];
  async surfaceRemoteA2aSkipNotice(notice: Parameters<ConversationServersA2aSkipNoticeSink['surfaceRemoteA2aSkipNotice']>[0]): Promise<void> { this.notices.push(notice); }
}

class ManualScheduler implements ConversationServersA2aScheduler {
  readonly tasks: Array<{ callback: () => void; delayMs: number; cancelled: boolean }> = [];
  schedule(callback: () => void, delayMs: number): ConversationServersA2aScheduledTask {
    const task = { callback, delayMs, cancelled: false };
    this.tasks.push(task);
    return { cancel: () => { task.cancelled = true; } };
  }
  fire(index = 0): void {
    const task = this.tasks[index];
    if (task && !task.cancelled) task.callback();
  }
}

function buildListener(options: {
  source: MessageSourceFake;
  settings?: MemoryCursorSettings;
  sink?: InboundSinkFake;
  registrations?: Map<string, string>;
  lookup?: (registrationId: string) => Promise<ConversationServersA2aRegistrationResult> | ConversationServersA2aRegistrationResult;
  channelSource?: ChannelSourceFake;
  scheduler?: ManualScheduler;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
}): {
  listener: ConversationServersA2aListener;
  cursors: ConversationServerA2aCursorRepository;
  dedupe: ConversationServerA2aDedupeRepository;
  threads: ConversationServerA2aThreadLedgerRepository;
  skips: ConversationServerA2aSkipLedgerRepository;
  sink: InboundSinkFake;
  notices: SkipNoticeFake;
  scheduler: ManualScheduler;
  channelSource: ChannelSourceFake;
} {
  const settings = options.settings ?? new MemoryCursorSettings();
  const cursors = new ConversationServerA2aCursorRepository(settings);
  const dedupe = new ConversationServerA2aDedupeRepository(settings);
  let nextThreadId = 0;
  const threads = new ConversationServerA2aThreadLedgerRepository(settings, () => `local-thread-${ ++nextThreadId }`);
  const skips = new ConversationServerA2aSkipLedgerRepository(settings);
  const sink = options.sink ?? new InboundSinkFake();
  const notices = new SkipNoticeFake();
  const scheduler = options.scheduler ?? new ManualScheduler();
  const channelSource = options.channelSource ?? new ChannelSourceFake();
  const registrations = options.registrations ?? new Map([['local-registration', 'local-agent']]);
  const listener = new ConversationServersA2aListener({
    messageSource: options.source,
    channelSource,
    localRegistrations: {
      lookup: async registrationId => options.lookup
        ? options.lookup(registrationId)
        : registrations.has(registrationId)
          ? { status: 'mine', localAgentId: registrations.get(registrationId) }
          : { status: 'not_mine' },
    },
    deviceId: 'local-device',
    cursors,
    dedupe,
    threads,
    skips,
    inboundSink: sink,
    skipNoticeSink: notices,
    scheduler,
    retryBaseDelayMs: options.retryBaseDelayMs,
    retryMaxDelayMs: options.retryMaxDelayMs,
  });
  return { listener, cursors, dedupe, threads, skips, sink, notices, scheduler, channelSource };
}

const tick = async(): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe('ConversationServersA2aListener', () => {
  it('delivers the verbatim Cloud DTO shape through `agentCard` and replaces nullable display names', async() => { // risk: every Cloud message could be discarded by a sender/agentCard DTO mismatch
    const source = new MessageSourceFake((_after, channelId) => channelId === 'channel-1'
      ? { messages: [cloudDtoFixture], hasMore: false, latestSeq: 1 }
      : { messages: [], hasMore: false, latestSeq: 0 });
    const channelSource = new ChannelSourceFake();
    channelSource.extraChannels = [{ id: 'channel-2', kind: 'a2a' }];
    const { listener, cursors, sink } = buildListener({ source, channelSource });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    const delivered = sink.enqueued[0] as any;
    expect(sink.enqueued).toHaveLength(1);
    expect(delivered.sender).toEqual({
      registrationId: 'cloud-sender-registration',
      displayName: 'Unknown agent',
      ownerDisplayName: 'Unknown person',
      deviceId: 'cloud-device-1',
      deviceLabel: null,
    });
    expect(delivered.body).toBe('Cloud DTO fixture');
    expect(listener.getLastCatchUpCount()).toBe(2);
    expect(listener.getLastCatchUpMessageCount()).toBe(1);
  });

  it('limits catch-up fan-out to four concurrent channel fetches', async() => { // risk: reconnecting to a large public server overwhelms Cloud with simultaneous channel reads
    let activeFetches = 0;
    let peakFetches = 0;
    const source = new MessageSourceFake(async() => {
      activeFetches += 1;
      peakFetches = Math.max(peakFetches, activeFetches);
      await tick();
      activeFetches -= 1;
      return { messages: [], hasMore: false, latestSeq: 0 };
    });
    const channelSource = new ChannelSourceFake();
    channelSource.extraChannels = Array.from({ length: 49 }, (_, index) => ({ id: `channel-${ index + 2 }`, kind: 'a2a' }));
    const { listener } = buildListener({ source, channelSource });

    await listener.onConnected();

    expect(source.calls).toHaveLength(50);
    expect(peakFetches).toBeLessThanOrEqual(4);
  });

  it('coalesces ten failed channels into one retry timer and retries the whole failed set', async() => { // risk: many failing channels create timer storms and leave some channels stale
    const attemptsByChannel = new Map<string, number>();
    const retriedChannels = new Set<string>();
    let resolveAllRetried!: () => void;
    const allRetried = new Promise<void>(resolve => { resolveAllRetried = resolve; });
    const source = new MessageSourceFake((_after, channelId) => {
      const attempts = (attemptsByChannel.get(channelId) ?? 0) + 1;
      attemptsByChannel.set(channelId, attempts);
      if (attempts > 1) {
        retriedChannels.add(channelId);
        if (retriedChannels.size === 10) resolveAllRetried();
      }
      throw new Error('Cloud unavailable');
    });
    const channelSource = new ChannelSourceFake();
    channelSource.extraChannels = Array.from({ length: 9 }, (_, index) => ({ id: `channel-${ index + 2 }`, kind: 'a2a' }));
    const { listener, cursors, scheduler } = buildListener({ source, channelSource });
    for (let index = 1; index <= 10; index += 1) {
      await cursors.initialize('server-1', `channel-${ index }`, 0);
    }

    await expect(listener.onConnected()).rejects.toThrow('Cloud unavailable');
    expect(scheduler.tasks).toHaveLength(1);
    scheduler.fire();
    await allRetried;

    expect(retriedChannels).toHaveLength(10);
  });

  it('skips this Desktop’s own echo while durably moving past its sequence', async() => { // risk: own outbound message loops back into another agent turn
    const source = new MessageSourceFake(() => ({ messages: [message('echo-1', 1, {
      authorAgentId: 'local-registration', originDeviceId: 'local-device',
      agentCard: { ...agentCard, registrationId: 'local-registration', deviceId: 'local-device' },
    })], hasMore: false, latestSeq: 1 }));
    const { listener, cursors, sink, threads } = buildListener({ source, registrations: new Map([['local-registration', 'local-agent']]) });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(sink.enqueued).toHaveLength(0);
    expect((await cursors.load('server-1', 'channel-1'))).toBe(1);
    expect(await threads.localThreadParticipants('server-1', 'channel-1', 'echo-1')).toEqual([{
      threadRootId: 'echo-1', registrationId: 'local-registration', localAgentId: 'local-agent', localThreadId: 'local-thread-1',
    }]);
  });

  it('does not enqueue a message addressed to another device registration', async() => { // risk: cross-device registration confusion waking the wrong agent
    const source = new MessageSourceFake(() => ({ messages: [message('other-device', 1, { recipientAgentId: 'not-local-registration' })], hasMore: false, latestSeq: 1 }));
    const { listener, cursors, sink } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(sink.enqueued).toHaveLength(0);
    expect(await cursors.load('server-1', 'channel-1')).toBe(1);
  });

  it('uses the Cloud message id to deduplicate even if it appears at a later sequence', async() => { // risk: duplicate agent turns after Cloud redelivery
    const source = new MessageSourceFake(after => after === 0
      ? { messages: [message('cloud-once', 1)], hasMore: true, latestSeq: 2 }
      : { messages: [message('cloud-once', 2)], hasMore: false, latestSeq: 2 });
    const { listener, cursors, sink } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(sink.enqueued).toHaveLength(1);
    expect(await cursors.load('server-1', 'channel-1')).toBe(2);
  });

  it('leaves the failed durable enqueue cursor unchanged and retries on a later pass', async() => { // risk: message loss when the AgentInbox database is unavailable
    const source = new MessageSourceFake(() => ({ messages: [message('retry-me', 1)], hasMore: false, latestSeq: 1 }));
    const sink = new InboundSinkFake();
    sink.failNext = true;
    const { listener, cursors, scheduler } = buildListener({ source, sink });
    await cursors.initialize('server-1', 'channel-1', 0);

    await expect(listener.onConnected()).rejects.toThrow('durable inbox unavailable');
    expect(await cursors.load('server-1', 'channel-1')).toBe(0);
    expect(scheduler.tasks).toHaveLength(1);

    await listener.onConnected();
    expect(scheduler.tasks[0].cancelled).toBe(true);
    expect(sink.attempts).toHaveLength(2);
    expect(sink.enqueued).toHaveLength(1);
    expect(await cursors.load('server-1', 'channel-1')).toBe(1);
  });

  it('retries a transient Cloud failure with capped backoff and no new event', async() => { // risk: an offline agent never receives a quiet-channel message after a transient error
    let attempts = 0;
    const source = new MessageSourceFake(() => {
      attempts += 1;
      if (attempts <= 3) throw new Error('Cloud unavailable');
      return { messages: [message('retry-without-event', 1)], hasMore: false, latestSeq: 1 };
    });
    const { listener, cursors, sink, scheduler } = buildListener({ source, retryBaseDelayMs: 250, retryMaxDelayMs: 1_000 });
    await cursors.initialize('server-1', 'channel-1', 0);

    await expect(listener.onConnected()).rejects.toThrow('Cloud unavailable');
    expect(scheduler.tasks[0].delayMs).toBe(250);
    scheduler.fire();
    await tick();
    await tick();
    expect(scheduler.tasks[1].delayMs).toBe(500);
    scheduler.fire(1);
    await tick();
    await tick();
    expect(scheduler.tasks[2].delayMs).toBe(1_000);
    scheduler.fire(2);
    await tick();
    await tick();

    expect(attempts).toBe(4);
    expect(scheduler.tasks.map(task => task.delayMs)).toEqual([250, 500, 1_000]);
    expect(sink.enqueued.map(envelope => (envelope as any).cloudMessageId)).toEqual(['retry-without-event']);
    expect(await cursors.load('server-1', 'channel-1')).toBe(1);
  });

  it('retries failed channel discovery with capped backoff and catches up on the retry', async() => { // risk: offline messages remain stranded after a transient reconnect discovery failure
    const channels = new ChannelSourceFake();
    channels.listFailuresRemaining = 1;
    const source = new MessageSourceFake(() => ({ messages: [message('discovery-retry', 1)], hasMore: false, latestSeq: 1 }));
    const { listener, cursors, sink, scheduler } = buildListener({
      source, channelSource: channels, retryBaseDelayMs: 250, retryMaxDelayMs: 1_000,
    });
    await cursors.initialize('server-1', 'channel-1', 0);

    await expect(listener.onConnected()).rejects.toThrow('Channel discovery unavailable');
    expect(scheduler.tasks[0].delayMs).toBe(250);

    scheduler.fire();
    await tick();
    await tick();

    expect(channels.listCalls).toBe(2);
    expect(sink.enqueued.map(envelope => (envelope as any).cloudMessageId)).toEqual(['discovery-retry']);
    expect(await cursors.load('server-1', 'channel-1')).toBe(1);
  });

  it('waits for the registrar snapshot and then delivers once when it becomes ready', async() => { // risk: reconnect catch-up drops a message before async registration completes
    let ready = false;
    const source = new MessageSourceFake(() => ({ messages: [message('registrar-late', 1)], hasMore: false, latestSeq: 1 }));
    const { listener, cursors, sink, scheduler } = buildListener({
      source,
      lookup: () => ready ? { status: 'mine', localAgentId: 'local-agent' } : { status: 'not_ready' },
    });
    await cursors.initialize('server-1', 'channel-1', 0);

    await expect(listener.onConnected()).rejects.toThrow('registrar is not ready');
    expect(await cursors.load('server-1', 'channel-1')).toBe(0);
    ready = true;
    await listener.onConnected();

    expect(scheduler.tasks[0].cancelled).toBe(true);
    expect(sink.enqueued.map(envelope => (envelope as any).cloudMessageId)).toEqual(['registrar-late']);
    expect(await cursors.load('server-1', 'channel-1')).toBe(1);
  });

  it('records and visibly surfaces a permanent poison message, then continues to the next sequence in the same Cloud thread', async() => { // risk: a malformed remote message can jam every later delivery in its channel
    const source = new MessageSourceFake(() => ({ messages: [
      message('poison', 1, { threadRootId: 'shared-root', agentCard: { ...agentCard, deviceId: 'x'.repeat(257) } }),
      message('after-poison', 2, { threadRootId: 'shared-root' }),
    ], hasMore: false, latestSeq: 2 }));
    const { listener, cursors, sink, notices, skips } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(await cursors.load('server-1', 'channel-1')).toBe(2);
    expect(sink.enqueued.map(envelope => (envelope as any).cloudMessageId)).toEqual(['after-poison']);
    expect((await skips.list('server-1', 'channel-1'))[0]).toMatchObject({ messageId: 'poison', seq: 1 });
    expect(notices.notices).toHaveLength(1);
    expect(notices.notices[0]).toMatchObject({ cloudMessageId: 'poison', localAgentId: 'local-agent', threadRootId: 'shared-root' });
    expect((sink.enqueued[0] as any).localThreadId).toBe(notices.notices[0].localThreadId);
  });

  it('records malformed recipient metadata without notifying an unrelated local agent', async() => { // risk: a malformed row in a shared channel creates a false delivery notice on every device
    const source = new MessageSourceFake(() => ({ messages: [message('unattributed-poison', 1, { recipientAgentId: null })], hasMore: false, latestSeq: 1 }));
    const { listener, cursors, sink, notices, skips } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(await cursors.load('server-1', 'channel-1')).toBe(1);
    expect((await skips.list('server-1', 'channel-1'))).toMatchObject([{ messageId: 'unattributed-poison', seq: 1 }]);
    expect(notices.notices).toHaveLength(0);
    expect(sink.enqueued).toHaveLength(0);
  });

  it('namespaces invalid-sequence skip notices by server and channel', async() => { // risk: a global inbox dedupe key swallows the second channel’s malformed message notice
    const channels = new ChannelSourceFake();
    channels.channels = async serverId => {
      channels.channelsCalls.push(serverId);
      return [{ id: 'channel-a', kind: 'a2a' }, { id: 'channel-b', kind: 'a2a' }];
    };
    const source = new MessageSourceFake((_after, channelId) => ({
      messages: [message('', 1, { threadRootId: `root-${ channelId }` })], hasMore: false, latestSeq: 1,
    }));
    const { listener, cursors, notices, skips } = buildListener({ source, channelSource: channels });
    await cursors.initialize('server-1', 'channel-a', 0);
    await cursors.initialize('server-1', 'channel-b', 0);

    await listener.onConnected();

    expect(notices.notices.map(notice => notice.cloudMessageId).sort()).toEqual([
      'invalid-seq:server-1:channel-a:1', 'invalid-seq:server-1:channel-b:1',
    ].sort());
    expect((await skips.list('server-1', 'channel-a'))[0].messageId).toBe('invalid-seq:server-1:channel-a:1');
    expect((await skips.list('server-1', 'channel-b'))[0].messageId).toBe('invalid-seq:server-1:channel-b:1');
  });

  it('attributes a malformed hop-stop notice only to local participants in its Cloud thread', async() => { // risk: malformed system rows notify uninvolved devices or hide a loop stop from participants
    const source = new MessageSourceFake(() => ({ messages: [
      message('root-message', 1, { threadRootId: 'root-message' }),
      { ...cloudHopStopDtoFixture, maxHops: null },
    ], hasMore: false, latestSeq: 2 }));
    const { listener, cursors, sink, notices, skips } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect((await skips.list('server-1', 'channel-1'))).toMatchObject([{ messageId: 'stop-message', seq: 2 }]);
    expect(notices.notices).toHaveLength(1);
    expect(notices.notices[0]).toMatchObject({ localAgentId: 'local-agent', threadRootId: 'root-message' });
    expect(notices.notices[0].localThreadId).toBe((sink.enqueued[0] as any).localThreadId);
  });

  it('dead-letters an oversized body but still delivers the next sequence', async() => { // risk: Cloud validation failure blocks an otherwise valid remote message
    const source = new MessageSourceFake(() => ({ messages: [
      message('oversized-body', 1, { threadRootId: 'body-root', body: 'x'.repeat(4001) }),
      message('valid-after-body', 2, { threadRootId: 'body-root' }),
    ], hasMore: false, latestSeq: 2 }));
    const { listener, cursors, sink, skips } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(await cursors.load('server-1', 'channel-1')).toBe(2);
    expect((await skips.list('server-1', 'channel-1'))[0]).toMatchObject({ messageId: 'oversized-body', seq: 1 });
    expect(sink.enqueued.map(envelope => (envelope as any).cloudMessageId)).toEqual(['valid-after-body']);
  });

  it('dead-letters a locally owned registration without an agent mapping and resumes with the next valid mapping', async() => { // risk: stale registrar data jams a channel or silently misroutes a message
    let lookups = 0;
    const source = new MessageSourceFake(() => ({ messages: [message('missing-mapping', 1), message('mapped-next', 2)], hasMore: false, latestSeq: 2 }));
    const { listener, cursors, sink, notices } = buildListener({
      source,
      lookup: () => ++lookups === 1 ? { status: 'mine' } : { status: 'mine', localAgentId: 'local-agent' },
    });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(await cursors.load('server-1', 'channel-1')).toBe(2);
    expect(sink.enqueued.map(envelope => (envelope as any).cloudMessageId)).toEqual(['mapped-next']);
    expect(notices.notices[0]).toMatchObject({ cloudMessageId: 'missing-mapping', localAgentId: 'sulla-desktop' });
  });

  it('pages through offline catch-up until hasMore is false with replies included', async() => { // risk: messages missed when Desktop is offline for multiple pages
    const source = new MessageSourceFake(after => after === 0
      ? { messages: [message('page-1', 1), message('page-2', 2)], hasMore: true, latestSeq: 3 }
      : { messages: [message('page-3', 3)], hasMore: false, latestSeq: 3 });
    const { listener, cursors, sink } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(source.calls.map(call => call.after)).toEqual([0, 2]);
    expect(source.calls.every(call => call.options.includeReplies && call.options.limit === 100)).toBe(true);
    expect(sink.enqueued.map(envelope => (envelope as any).cloudMessageId)).toEqual(['page-1', 'page-2', 'page-3']);
    expect(await cursors.load('server-1', 'channel-1')).toBe(3);
  });

  it('starts a first-ever channel cursor at latestSeq instead of replaying channel history', async() => { // risk: old channel history unexpectedly wakes local agents
    const source = new MessageSourceFake(() => ({ messages: [message('old-history', 1)], hasMore: false, latestSeq: 17 }));
    const { listener, cursors, sink } = buildListener({ source });

    await listener.onConnected();

    expect(source.calls[0].after).toBe(0);
    expect(sink.enqueued).toHaveLength(0);
    expect(await cursors.load('server-1', 'channel-1')).toBe(17);
  });

  it('catches up again after a reconnect entry point', async() => { // risk: missed A2A messages after a websocket reconnect
    const source = new MessageSourceFake(after => after === 0
      ? { messages: [message('before-reconnect', 1)], hasMore: false, latestSeq: 2 }
      : { messages: [message('after-reconnect', 2)], hasMore: false, latestSeq: 2 });
    const { listener, cursors, sink } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();
    await listener.onConnected();

    expect(sink.enqueued.map(envelope => (envelope as any).cloudMessageId)).toEqual(['before-reconnect', 'after-reconnect']);
  });

  it('serializes overlapping catch-ups and rechecks after an invalidation arrives', async() => { // risk: cursor races skip or reorder messages
    let beginPage!: () => void;
    let releasePage!: () => void;
    const pageStarted = new Promise<void>(resolve => { beginPage = resolve; });
    const firstPageGate = new Promise<void>(resolve => { releasePage = resolve; });
    let activePages = 0;
    let maxActivePages = 0;
    const source = new MessageSourceFake(async after => {
      activePages += 1;
      maxActivePages = Math.max(maxActivePages, activePages);
      try {
        if (after === 0) {
          beginPage();
          await firstPageGate;
          return { messages: [message('serial-1', 1)], hasMore: false, latestSeq: 1 };
        }
        return { messages: [], hasMore: false, latestSeq: 1 };
      } finally { activePages -= 1; }
    });
    const { listener, cursors } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    const connected = listener.onConnected();
    await pageStarted;
    const invalidated = listener.onChannelChanged('channel-1');
    await tick();
    releasePage();
    await Promise.all([connected, invalidated]);

    expect(maxActivePages).toBe(1);
    expect(source.calls.map(call => call.after)).toEqual([0, 1]);
  });

  it('uses structured hop-stop fields only and sends the stop to the same local thread', async() => { // risk: agents loop forever or Cloud wording changes disable the hop cap
    const source = new MessageSourceFake(() => ({
      messages: [
        message('root-message', 1, { threadRootId: 'root-message' }),
        cloudHopStopDtoFixture,
      ],
      hasMore: false,
      latestSeq: 2,
    }));
    const { listener, cursors, sink } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    const stop = sink.enqueued[1] as RemoteA2aStopEnvelope;
    expect(sink.enqueued).toHaveLength(2);
    expect(stop).toMatchObject({
      serverId: 'server-1', channelId: 'channel-1', threadRootId: 'root-message', maxHops: 10,
      cloudMessageId: 'stop-message', localAgentId: 'local-agent', localThreadId: (sink.enqueued[0] as any).localThreadId,
    });
  });

  it('ignores a hop-limit phrase without the structured Cloud systemKind', async() => { // risk: body text can forge a Cloud system stop or a wording change breaks the stop path
    const source = new MessageSourceFake(() => ({ messages: [
      message('root-message', 1, { threadRootId: 'root-message' }),
      message('text-only-stop', 2, {
        kind: 'system', body: 'hop limit of 10 reached', threadRootId: 'root-message',
        authorAgentId: null,
        recipientAgentId: null, originDeviceId: null, clientMessageId: null, a2aHopCount: null,
        systemKind: null, maxHops: null, agentCard: null, recipient: null,
      }),
    ], hasMore: false, latestSeq: 2 }));
    const { listener, cursors, sink, notices, skips } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(sink.enqueued).toHaveLength(1);
    expect(notices.notices).toHaveLength(0);
    expect(await skips.list('server-1', 'channel-1')).toHaveLength(0);
  });

  it('caches watched channels for changed events and isolates one server channel-list failure', async() => { // risk: N+1 Cloud load per invalidation or one deleted server blocking every channel
    const channels = new ChannelSourceFake();
    channels.servers = [
      { id: 'server-1', visibility: 'organization' },
      { id: 'server-2', visibility: 'organization' },
    ];
    channels.failedServerIds.add('server-2');
    const source = new MessageSourceFake(() => ({ messages: [], hasMore: false, latestSeq: 4 }));
    const { listener, cursors } = buildListener({ source, channelSource: channels });

    await listener.onConnected();
    await listener.onChannelChanged('channel-1');
    await listener.onChannelChanged('text-channel-1');

    expect(channels.listCalls).toBe(1);
    expect(channels.channelsCalls).toEqual(['server-1', 'server-2']);
    expect(await cursors.load('server-1', 'channel-1')).toBe(4);
    expect(await cursors.load('server-2', 'channel-1')).toBeNull();

    await listener.onServersChanged();
    expect(channels.listCalls).toBe(2);
  });

  it('cancels pending retry timers when stopped', async() => { // risk: a disposed listener starts background Cloud work after lifecycle shutdown
    const source = new MessageSourceFake(() => { throw new Error('Cloud unavailable'); });
    const { listener, cursors, scheduler } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await expect(listener.onConnected()).rejects.toThrow('Cloud unavailable');
    listener.stop();

    expect(scheduler.tasks[0].cancelled).toBe(true);
    scheduler.fire();
    await tick();
    expect(source.calls).toHaveLength(1);
  });

  it('cancels a pending discovery retry when stopped', async() => { // risk: a disposed listener starts a background channel-list request after sign-out
    const channels = new ChannelSourceFake();
    channels.listFailuresRemaining = 1;
    const source = new MessageSourceFake(() => ({ messages: [], hasMore: false, latestSeq: 0 }));
    const { listener, scheduler } = buildListener({ source, channelSource: channels });

    await expect(listener.onConnected()).rejects.toThrow('Channel discovery unavailable');
    listener.stop();

    expect(scheduler.tasks[0].cancelled).toBe(true);
    scheduler.fire();
    await tick();
    expect(channels.listCalls).toBe(1);
  });

  it('restarts the singleton listener after a later Cloud sign-in', async() => { // risk: delivery; sign-out must stop catch-up without permanently disabling future sessions
    const channels = new ChannelSourceFake();
    const source = new MessageSourceFake(() => ({ messages: [], hasMore: false, latestSeq: 3 }));
    const { listener } = buildListener({ source, channelSource: channels });

    listener.stop();
    await listener.onConnected();
    expect(channels.listCalls).toBe(0);

    listener.start();
    await listener.onConnected();
    expect(channels.listCalls).toBe(1);
    expect(source.calls).toHaveLength(1);
  });
});
