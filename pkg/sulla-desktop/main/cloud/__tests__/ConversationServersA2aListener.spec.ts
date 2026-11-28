// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { A2aSender } from '../../../shared/conversationServerA2a';
import {
  ConversationServersA2aListener,
  type ConversationServersA2aChannelSource,
  type ConversationServersA2aInboundSink,
  type ConversationServersA2aMessage,
  type ConversationServersA2aMessagePage,
  type ConversationServersA2aMessageSource,
} from '../ConversationServersA2aListener';
import { ConversationServerA2aCursorRepository, type ConversationServerA2aCursorSettings } from '../../../agent/services/ConversationServerA2aCursorRepository';
import type { RemoteA2aStopEnvelope } from '../../../agent/services/AgentInbox';

const sender: A2aSender = {
  registrationId: 'remote-registration',
  displayName: 'Remote Agent',
  ownerDisplayName: 'Remote Person',
  deviceId: 'remote-device',
  deviceLabel: 'Remote Mac',
};

function message(id: string, seq: number, overrides: Partial<ConversationServersA2aMessage> = {}): ConversationServersA2aMessage {
  return {
    id,
    seq,
    kind: 'a2a',
    body: 'hello from remote',
    authorAgentId: sender.registrationId,
    recipientAgentId: 'local-registration',
    originDeviceId: 'remote-device',
    a2aHopCount: 2,
    sender,
    createdAt: '2026-11-28T20:00:00.000Z',
    ...overrides,
  };
}

class MemoryCursorSettings implements ConversationServerA2aCursorSettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> {
    return this.values.has(property) ? this.values.get(property) : defaultValue;
  }
  async set(property: string, value: unknown): Promise<void> {
    this.values.set(property, JSON.parse(JSON.stringify(value)));
  }
}

class MessageSourceFake implements ConversationServersA2aMessageSource {
  readonly calls: Array<{ serverId: string; channelId: string; after: number; options: { includeReplies: true; limit: 100 } }> = [];
  constructor(private readonly getPage: (after: number) => ConversationServersA2aMessagePage | Promise<ConversationServersA2aMessagePage>) {}
  async listAfter(serverId: string, channelId: string, after: number, options: { includeReplies: true; limit: 100 }): Promise<ConversationServersA2aMessagePage> {
    this.calls.push({ serverId, channelId, after, options });
    return this.getPage(after);
  }
}

class ChannelSourceFake implements ConversationServersA2aChannelSource {
  async list(): Promise<Array<{ id: string; visibility?: string }>> {
    return [{ id: 'server-1', visibility: 'organization' }];
  }
  async channels(): Promise<Array<{ id: string; kind: string }>> {
    return [{ id: 'channel-1', kind: 'a2a' }];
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

function buildListener(options: {
  source: MessageSourceFake;
  settings?: MemoryCursorSettings;
  sink?: InboundSinkFake;
  registrations?: Map<string, string>;
}): {
  listener: ConversationServersA2aListener;
  cursors: ConversationServerA2aCursorRepository;
  sink: InboundSinkFake;
} {
  const settings = options.settings ?? new MemoryCursorSettings();
  const cursors = new ConversationServerA2aCursorRepository(settings);
  const sink = options.sink ?? new InboundSinkFake();
  const registrations = options.registrations ?? new Map([['local-registration', 'local-agent']]);
  const listener = new ConversationServersA2aListener({
    messageSource: options.source,
    channelSource: new ChannelSourceFake(),
    localRegistrations: {
      isLocalRegistration: async registrationId => registrations.has(registrationId),
      localAgentForRegistration: async registrationId => registrations.get(registrationId),
    },
    deviceId: 'local-device',
    cursors,
    inboundSink: sink,
  });
  return { listener, cursors, sink };
}

describe('ConversationServersA2aListener', () => {
  it('skips this Desktop’s own echo while durably moving past its sequence', async() => { // risk: own outbound message loops back into a second agent turn
    const source = new MessageSourceFake(() => ({ messages: [message('echo-1', 1, { originDeviceId: 'local-device', authorAgentId: 'local-registration' })], hasMore: false, latestSeq: 1 }));
    const { listener, cursors, sink } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(sink.enqueued).toHaveLength(0);
    expect((await cursors.load('server-1', 'channel-1'))?.lastProcessedSeq).toBe(1);
  });

  it('does not enqueue a message addressed to another device registration', async() => { // risk: cross-device registration confusion waking the wrong agent
    const source = new MessageSourceFake(() => ({
      messages: [message('other-device', 1, { recipientAgentId: 'not-local-registration' })],
      hasMore: false,
      latestSeq: 1,
    }));
    const { listener, cursors, sink } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(sink.enqueued).toHaveLength(0);
    expect((await cursors.load('server-1', 'channel-1'))?.lastProcessedSeq).toBe(1);
  });

  it('uses the Cloud message id to deduplicate even if the same id appears at a later sequence', async() => { // risk: duplicate agent turns after Cloud redelivery
    const source = new MessageSourceFake(after => after === 0
      ? { messages: [message('cloud-once', 1)], hasMore: true, latestSeq: 2 }
      : { messages: [message('cloud-once', 2)], hasMore: false, latestSeq: 2 });
    const { listener, cursors, sink } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();

    expect(sink.enqueued).toHaveLength(1);
    expect((await cursors.load('server-1', 'channel-1'))?.lastProcessedSeq).toBe(2);
  });

  it('leaves the failed message cursor unchanged and retries it on the next pass', async() => { // risk: message loss when durable inbox enqueue is unavailable
    const source = new MessageSourceFake(() => ({ messages: [message('retry-me', 1)], hasMore: false, latestSeq: 1 }));
    const sink = new InboundSinkFake();
    sink.failNext = true;
    const { listener, cursors } = buildListener({ source, sink });
    await cursors.initialize('server-1', 'channel-1', 0);

    await expect(listener.onConnected()).rejects.toThrow('durable inbox unavailable');
    expect((await cursors.load('server-1', 'channel-1'))?.lastProcessedSeq).toBe(0);

    await listener.onConnected();
    expect(sink.attempts).toHaveLength(2);
    expect(sink.enqueued).toHaveLength(1);
    expect((await cursors.load('server-1', 'channel-1'))?.lastProcessedSeq).toBe(1);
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
    expect(sink.enqueued.map(envelope => envelope.cloudMessageId)).toEqual(['page-1', 'page-2', 'page-3']);
    expect((await cursors.load('server-1', 'channel-1'))?.lastProcessedSeq).toBe(3);
  });

  it('starts a first-ever channel cursor at latestSeq instead of replaying channel history', async() => { // risk: old history replay unexpectedly executes remote turns
    const source = new MessageSourceFake(() => ({ messages: [message('old-history', 1)], hasMore: false, latestSeq: 17 }));
    const { listener, cursors, sink } = buildListener({ source });

    await listener.onConnected();

    expect(source.calls[0].after).toBe(0);
    expect(sink.enqueued).toHaveLength(0);
    expect((await cursors.load('server-1', 'channel-1'))?.lastProcessedSeq).toBe(17);
  });

  it('catches up again after a reconnect entry point', async() => { // risk: missed A2A messages after a socket reconnect
    const source = new MessageSourceFake(after => after === 0
      ? { messages: [message('before-reconnect', 1)], hasMore: false, latestSeq: 2 }
      : { messages: [message('after-reconnect', 2)], hasMore: false, latestSeq: 2 });
    const { listener, cursors, sink } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    await listener.onConnected();
    await listener.onConnected();

    expect(sink.enqueued.map(envelope => envelope.cloudMessageId)).toEqual(['before-reconnect', 'after-reconnect']);
  });

  it('serializes overlapping catch-ups for one channel and rechecks after an invalidation arrives', async() => { // risk: cursor races skip or reorder messages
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
      } finally {
        activePages -= 1;
      }
    });
    const { listener, cursors } = buildListener({ source });
    await cursors.initialize('server-1', 'channel-1', 0);

    const connected = listener.onConnected();
    await pageStarted;
    const invalidated = listener.onChannelChanged('channel-1');
    await new Promise<void>(resolve => setImmediate(resolve));
    releasePage();
    await Promise.all([connected, invalidated]);

    expect(maxActivePages).toBe(1);
    expect(source.calls.map(call => call.after)).toEqual([0, 1]);
  });

  it('turns a hop-limit system message into a stop notice for a locally participating thread', async() => { // risk: agents continue an automatic reply loop past the Cloud hop cap
    const source = new MessageSourceFake(() => ({
      messages: [
        message('root-message', 1, { threadRootId: 'root-message' }),
        {
          id: 'stop-message',
          seq: 2,
          kind: 'system',
          body: 'Agent conversation stopped: hop limit of 10 reached.',
          rootMessageId: 'root-message',
          originDeviceId: 'local-device',
        },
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
      serverId: 'server-1',
      channelId: 'channel-1',
      threadRootId: 'root-message',
      maxHops: 10,
      cloudMessageId: 'stop-message',
      localAgentId: 'local-agent',
    });
  });
});
