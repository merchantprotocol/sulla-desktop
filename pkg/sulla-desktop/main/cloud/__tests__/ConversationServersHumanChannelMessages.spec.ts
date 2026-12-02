// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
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
} from '../ConversationServersA2aListener';
import {
  ConversationServerA2aCursorRepository,
  ConversationServerA2aDedupeRepository,
  ConversationServerA2aSkipLedgerRepository,
  ConversationServerA2aThreadLedgerRepository,
  type ConversationServerA2aCursorSettings,
} from '../../../agent/services/ConversationServerA2aCursorRepository';
import { ConversationServersHumanScopeWatchPolicy } from '../ConversationServersChannelWatchPolicy';
import { ConversationServersHumanMessageDelivery, ConversationServersHumanMessageLog } from '../ConversationServersHumanMessageDelivery';
import { ConversationServersHumanThreadRepository } from '../ConversationServersHumanThreadRepository';
import { ConversationServersChannelMentionRoster, ConversationServersHumanChannelRowHandler } from '../ConversationServersHumanChannelRowHandler';

class MemorySettings implements ConversationServerA2aCursorSettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> { return this.values.has(property) ? this.values.get(property) : defaultValue }
  async set(property: string, value: unknown, cast?: string): Promise<void> { this.values.set(property, cast === 'json' ? JSON.parse(JSON.stringify(value)) : value) }
  async delete(property: string): Promise<void> { this.values.delete(property) }
}

/** In-memory Cloud: one org server and one joined public server with text channels. Only the network is faked. */
class FakeCloud implements ConversationServersA2aChannelSource, ConversationServersA2aMessageSource {
  readonly channelRows = new Map<string, ConversationServersA2aMessage[]>();
  readonly pagedChannels: string[] = [];
  threadRootFetchCount = 0;
  remoteChannelAgents: Array<{ registrationId: string; localAgentId: string; displayName: string }> = [];
  channelAgentFailuresRemaining = 0;

  async list(): Promise<Array<{ id: string; visibility?: string; orgId?: string | null; joined?: boolean }>> {
    return [{ id: 'server-1', visibility: 'organization', orgId: 'org-1' }];
  }

  async listJoined(): Promise<Array<{ id: string; visibility?: string; orgId?: string | null; joined?: boolean }>> {
    return [{ id: 'public-1', visibility: 'public', joined: true }];
  }

  async channels(serverId: string): Promise<Array<{ id: string; kind: string }>> {
    return serverId === 'server-1' ? [{ id: 'general', kind: 'text' }] : [{ id: 'public-general', kind: 'text' }];
  }

  async listChannelAgents(): Promise<Array<{ registrationId: string; localAgentId: string; displayName: string }>> {
    if (this.channelAgentFailuresRemaining > 0) {
      this.channelAgentFailuresRemaining--;
      throw new Error('Channel agent roster unavailable');
    }
    return this.remoteChannelAgents;
  }

  post(channelId: string, id: string, overrides: Partial<ConversationServersA2aMessage> = {}): ConversationServersA2aMessage {
    const rows = this.channelRows.get(channelId) ?? [];
    const row: ConversationServersA2aMessage = {
      id, serverId: 'server-1', channelId, seq: rows.length + 1,
      authorUserId: 'person-1', authorAgentId: null, kind: 'text', body: 'hello', mentions: [],
      createdAt: '2026-12-01T20:00:00.000Z', editedAt: null, threadRootId: null, replyCount: 0, reactions: [], pinnedAt: null,
      agentCard: null, recipientAgentId: null, originDeviceId: null, clientMessageId: null, a2aHopCount: null,
      systemKind: null, maxHops: null, recipient: null,
      ...overrides,
    };
    this.channelRows.set(channelId, [...rows, row]);
    return row;
  }

  async listAfter(_serverId: string, channelId: string, after: number): Promise<ConversationServersA2aMessagePage> {
    this.pagedChannels.push(channelId);
    const rows = this.channelRows.get(channelId) ?? [];
    return { messages: rows.filter(row => row.seq > after), hasMore: false, latestSeq: rows.length };
  }

  async getThreadRoot(_serverId: string, channelId: string, threadRootId: string): Promise<ConversationServersA2aMessage | null> {
    this.threadRootFetchCount++;
    return (this.channelRows.get(channelId) ?? []).find(row => row.id === threadRootId) ?? null;
  }
}

/** This device's registrar: two local agents registered in org-1. */
class LocalRegistrar {
  readonly registrations = [
    { registrationId: 'reg-sulla', orgId: 'org-1', localAgentId: 'sulla', displayName: 'Sulla' },
    { registrationId: 'reg-writer', orgId: 'org-1', localAgentId: 'writer', displayName: 'Writer' },
  ];
  isReady(): boolean { return true }
  registrationsInOrg(orgId: string) { return this.registrations.filter(registration => registration.orgId === orgId) }
  registrationsAcrossOrgs() { return this.registrations }
  async lookup(registrationId: string): Promise<ConversationServersA2aRegistrationResult> {
    const local = this.registrations.find(registration => registration.registrationId === registrationId);
    return local ? { status: 'mine', localAgentId: local.localAgentId } : { status: 'not_mine' };
  }
}

class InboundSink implements ConversationServersA2aInboundSink {
  readonly enqueued: Array<Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0]> = [];
  failNext = false;
  async receiveRemoteA2a(envelope: Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0]): Promise<'queued'> {
    if (this.failNext) { this.failNext = false; throw new Error('durable inbox unavailable') }
    this.enqueued.push(envelope);
    return 'queued';
  }
}

class ManualScheduler implements ConversationServersA2aScheduler {
  scheduledCount = 0;
  schedule(): ConversationServersA2aScheduledTask {
    this.scheduledCount++;
    return { cancel: () => undefined };
  }
}

const activeListeners = new Set<ConversationServersA2aListener>();

afterEach(() => {
  for (const listener of activeListeners) listener.stop();
  activeListeners.clear();
  vi.useRealTimers();
});

function build(scheduler: ConversationServersA2aScheduler = new ManualScheduler()) {
  const settings = new MemorySettings();
  const cloud = new FakeCloud();
  const registrar = new LocalRegistrar();
  const sink = new InboundSink();
  const lines: string[] = [];
  const log = new ConversationServersHumanMessageLog({ log: (line: string) => { lines.push(line) } });
  let nextThread = 0;
  const threads = new ConversationServerA2aThreadLedgerRepository(settings, () => `local-thread-${ ++nextThread }`);
  const humanThreads = new ConversationServersHumanThreadRepository(settings);
  const cursors = new ConversationServerA2aCursorRepository(settings);
  const delivery = new ConversationServersHumanMessageDelivery({ localRegistrations: registrar, threads, humanThreads, inboundSink: sink, log });
  const listener = new ConversationServersA2aListener({
    messageSource: cloud,
    channelSource: cloud,
    localRegistrations: registrar,
    deviceId: 'my-device',
    cursors,
    dedupe: new ConversationServerA2aDedupeRepository(settings),
    threads,
    skips: new ConversationServerA2aSkipLedgerRepository(settings),
    inboundSink: sink,
    skipNoticeSink: { surfaceRemoteA2aSkipNotice: async() => undefined },
    scheduler,
    watchPolicy: new ConversationServersHumanScopeWatchPolicy(registrar),
    humanRows: new ConversationServersHumanChannelRowHandler({
      roster: new ConversationServersChannelMentionRoster(registrar, cloud),
      humanThreads,
      delivery,
      log,
    }),
  });
  activeListeners.add(listener);
  return { cloud, sink, lines, listener, cursors, humanThreads };
}

describe('Human messages in conversation channels', () => {
  it('delivers a human @mention in a private organization channel exactly once, with untrusted framing and a reply grant', async() => { // risk: delivery; private-server mentions must keep reaching the named agent once
    const { cloud, sink, lines, listener, humanThreads } = build();
    await listener.onConnected();
    cloud.post('general', 'h1', { body: 'hey @Writer can you summarize the launch?', authorDisplayName: 'Jordan' });

    await listener.onChannelChanged('general');
    await listener.onChannelChanged('general');
    await listener.onConnected();

    expect(sink.enqueued).toHaveLength(1);
    expect(sink.enqueued[0]).toMatchObject({
      authorKind: 'human', cloudMessageId: 'h1', serverId: 'server-1', channelId: 'general', threadRootId: 'h1',
      recipientRegistrationId: 'reg-writer', recipientLocalAgentId: 'writer', body: 'hey @Writer can you summarize the launch?',
      sender: { ownerDisplayName: 'Jordan' },
    });
    expect(await humanThreads.grantFor('server-1', 'general', 'h1', 'writer')).toMatchObject({ registrationId: 'reg-writer' });
    expect(await humanThreads.grantFor('server-1', 'general', 'h1', 'sulla')).toBeNull();
    expect(lines).toContain('[A2A] Human message delivered (channel general, h1, writer)');
  });

  it('ignores a mention two registrations answer to and still moves past it', async() => { // risk: wrong-recipient execution; Desktop must not guess which agent a person meant
    const { cloud, sink, lines, listener, cursors } = build();
    cloud.remoteChannelAgents = [{ registrationId: 'reg-other-person-sulla', localAgentId: 'sulla', displayName: 'Sulla' }];
    await listener.onConnected();
    cloud.post('general', 'h1', { body: '@sulla what is the status?' });

    await listener.onChannelChanged('general');

    expect(sink.enqueued).toHaveLength(0);
    expect(lines).toContain('[A2A] Human message ignored (ambiguous mention @sulla)');
    expect(await cursors.load('server-1', 'general')).toBe(1);
  });

  it('holds the cursor when the remote mention roster fails, then ignores the now-known ambiguous mention', async() => { // risk: wrong-recipient execution; incomplete rosters must never wake a local agent
    const { cloud, sink, lines, listener, cursors } = build();
    cloud.channelAgentFailuresRemaining = 1;
    cloud.remoteChannelAgents = [{ registrationId: 'reg-other-person-sulla', localAgentId: 'sulla', displayName: 'Sulla' }];
    await listener.onConnected();
    cloud.post('general', 'h-roster-retry', { body: '@sulla what is the status?' });

    await expect(listener.onChannelChanged('general')).rejects.toThrow('Channel agent roster unavailable');
    expect(sink.enqueued).toHaveLength(0);
    expect(await cursors.load('server-1', 'general')).toBe(0);

    await listener.onChannelChanged('general');
    expect(sink.enqueued).toHaveLength(0);
    expect(lines).toContain('[A2A] Human message ignored (ambiguous mention @sulla)');
    expect(await cursors.load('server-1', 'general')).toBe(1);
  });

  it('never dispatches agent-authored channel text, even when it mentions a local agent', async() => { // risk: agent-to-agent loops in human channels
    const { cloud, sink, listener } = build();
    await listener.onConnected();
    cloud.post('general', 'a1', { authorAgentId: 'reg-remote', authorKind: 'agent', body: '@writer ping' });
    cloud.post('general', 'a2', { authorAgentId: 'reg-remote', body: '@writer ping again' });

    await listener.onChannelChanged('general');

    expect(sink.enqueued).toHaveLength(0);
  });

  it('delivers a human @mention in a joined public-server channel to the local agent', async() => { // risk: delivery; public-server messages addressed to local agents must not be dropped
    const { cloud, sink, listener } = build();
    await listener.onConnected();
    cloud.post('public-general', 'h-public', { serverId: 'public-1', body: 'hey @Writer, can you help?' });
    await listener.onChannelChanged('public-general');

    expect(cloud.pagedChannels).toContain('public-general');
    expect(sink.enqueued).toHaveLength(1);
    expect(sink.enqueued[0]).toMatchObject({ serverId: 'public-1', channelId: 'public-general', cloudMessageId: 'h-public', recipientLocalAgentId: 'writer' });
  });

  it('delivers a human reply without a mention when the thread root was authored by a local agent', async() => { // risk: delivery; a person answering an agent's post must reach that agent
    const { cloud, sink, listener } = build();
    await listener.onConnected();
    cloud.post('general', 'agent-root', { authorAgentId: 'reg-sulla', authorKind: 'agent', body: 'Deploy finished.' });
    cloud.post('general', 'h-reply', { threadRootId: 'agent-root', body: 'thanks, did the migrations run?' });
    cloud.post('general', 'h-other', { threadRootId: 'someone-elses-root', body: 'unrelated reply' });

    await listener.onChannelChanged('general');

    expect(sink.enqueued).toHaveLength(1);
    expect(sink.enqueued[0]).toMatchObject({ cloudMessageId: 'h-reply', threadRootId: 'agent-root', recipientLocalAgentId: 'sulla' });
  });

  it('resolves a pre-baseline local-agent root on demand before routing a human reply', async() => { // risk: missed delivery; first-watch history is skipped but its reply authorship must remain resolvable
    const { cloud, sink, listener } = build();
    cloud.post('general', 'old-agent-root', { authorAgentId: 'reg-sulla', authorKind: 'agent', body: 'Deploy finished.' });
    await listener.onConnected();
    cloud.post('general', 'new-human-reply', { threadRootId: 'old-agent-root', body: 'thanks, did the migrations run?' });

    await listener.onChannelChanged('general');

    expect(sink.enqueued).toHaveLength(1);
    expect(sink.enqueued[0]).toMatchObject({ cloudMessageId: 'new-human-reply', threadRootId: 'old-agent-root', recipientLocalAgentId: 'sulla' });
  });

  it('ignores a system-rooted thread, advances the cursor, and does not retry root lookup', async() => { // risk: listener availability; system-authored threads must not hold the channel cursor or wake an agent
    vi.useFakeTimers();
    const scheduler = new ManualScheduler();
    const { cloud, sink, lines, listener, cursors } = build(scheduler);
    await listener.onConnected();
    cloud.post('general', 'system-root', {
      kind: 'system', authorKind: 'system', systemKind: 'a2a_hop_limit', maxHops: 10,
      body: 'Agent response stopped at the hop limit.',
    });
    cloud.post('general', 'system-root-reply', { threadRootId: 'system-root', body: '@writer please continue this thread' });

    await listener.onChannelChanged('general');

    expect(sink.enqueued).toHaveLength(0);
    expect(await cursors.load('server-1', 'general')).toBe(2);
    expect(cloud.threadRootFetchCount).toBe(1);
    expect(lines.filter(line => line === '[A2A] Thread root ignored (system author, general/system-root)')).toHaveLength(1);

    expect(scheduler.scheduledCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);

    await listener.onChannelChanged('general');

    expect(await cursors.load('server-1', 'general')).toBe(2);
    expect(cloud.threadRootFetchCount).toBe(1);
    expect(lines.filter(line => line === '[A2A] Thread root ignored (system author, general/system-root)')).toHaveLength(1);
  });

  it('resolves a pre-baseline human root before routing an agent row in that thread', async() => { // risk: agent wake; a human-rooted thread must remain display-only across the first-watch baseline
    const { cloud, sink, listener } = build();
    cloud.post('general', 'old-human-root', { authorKind: 'human', body: '@writer please take a look' });
    await listener.onConnected();
    cloud.post('general', 'new-agent-row', {
      kind: 'a2a', threadRootId: 'old-human-root', authorAgentId: 'reg-remote', authorKind: 'agent',
      recipientAgentId: 'reg-writer', originDeviceId: 'remote-device', a2aHopCount: 1,
      agentCard: { registrationId: 'reg-remote', displayName: 'Remote', ownerDisplayName: 'Remote Person', deviceId: 'remote-device', deviceLabel: null },
      body: 'This stays display-only.',
    });

    await listener.onChannelChanged('general');

    expect(sink.enqueued).toHaveLength(0);
  });

  it('delivers a human reply in a joined public-server thread started by a local agent', async() => { // risk: delivery; public-server replies to a local agent must reach its thread
    const { cloud, sink, listener } = build();
    await listener.onConnected();
    cloud.post('public-general', 'public-agent-root', { serverId: 'public-1', authorAgentId: 'reg-sulla', authorKind: 'agent', body: 'I can help.' });
    cloud.post('public-general', 'public-human-reply', { serverId: 'public-1', threadRootId: 'public-agent-root', body: 'Please do.' });

    await listener.onChannelChanged('public-general');

    expect(sink.enqueued).toHaveLength(1);
    expect(sink.enqueued[0]).toMatchObject({ serverId: 'public-1', channelId: 'public-general', cloudMessageId: 'public-human-reply', threadRootId: 'public-agent-root', recipientLocalAgentId: 'sulla' });
  });

  it('keeps the cursor when the durable enqueue fails and delivers once on retry', async() => { // risk: data loss; a failed enqueue must not drop the message
    const { cloud, sink, listener, cursors } = build();
    await listener.onConnected();
    cloud.post('general', 'h1', { body: '@writer draft the notes' });
    sink.failNext = true;

    await expect(listener.onChannelChanged('general')).rejects.toThrow('durable inbox unavailable');
    expect(await cursors.load('server-1', 'general')).toBe(0);

    await listener.onChannelChanged('general');
    expect(sink.enqueued.map(envelope => (envelope as { cloudMessageId: string }).cloudMessageId)).toEqual(['h1']);
    expect(await cursors.load('server-1', 'general')).toBe(1);
  });

  it('does not replay channel history that existed before the first listing', async() => { // risk: irreversible side effects; old requests must not re-execute
    const { cloud, sink, listener } = build();
    cloud.post('general', 'old-1', { body: '@writer old request' });
    cloud.post('general', 'old-2', { body: '@sulla another old request' });

    await listener.onConnected();
    await listener.onChannelChanged('general');

    expect(sink.enqueued).toHaveLength(0);
  });

  it('keeps the hop cap: a row at the cap is ignored, agent rows in a human thread stay display-only, and Cloud hop stops still reach the agent', async() => { // risk: runaway agent loops
    const { cloud, sink, lines, listener } = build();
    await listener.onConnected();
    cloud.post('general', 'h-capped', { body: '@writer go', a2aHopCount: 10 });
    cloud.post('general', 'h-root', { body: '@writer start here' });
    cloud.post('general', 'a2a-in-human-thread', {
      kind: 'a2a', threadRootId: 'h-root', authorAgentId: 'reg-remote', recipientAgentId: 'reg-writer', a2aHopCount: 1, originDeviceId: 'remote-device', body: 'agent reply',
      agentCard: { registrationId: 'reg-remote', displayName: 'Remote', ownerDisplayName: 'Remote Person', deviceId: 'remote-device', deviceLabel: null },
    });
    cloud.post('general', 'stop', { kind: 'system', systemKind: 'a2a_hop_limit', maxHops: 10, threadRootId: 'h-root', body: 'stopped' });

    await listener.onChannelChanged('general');

    expect(lines).toContain('[A2A] Human message ignored (hop limit of 10 reached)');
    const delivered = sink.enqueued.map(envelope => ('cloudMessageId' in envelope ? envelope.cloudMessageId : ''));
    expect(delivered).toEqual(['h-root', 'stop']);
    expect(sink.enqueued[1]).toMatchObject({ localAgentId: 'writer', maxHops: 10, threadRootId: 'h-root' });
  });
});
