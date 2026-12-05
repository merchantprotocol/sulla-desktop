// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it } from 'vitest';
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
  private readonly values = new Map<string, unknown>();

  async get(property: string, defaultValue: unknown = null): Promise<unknown> {
    return this.values.has(property) ? this.values.get(property) : defaultValue;
  }

  async set(property: string, value: unknown, cast?: string): Promise<void> {
    this.values.set(property, cast === 'json' ? JSON.parse(JSON.stringify(value)) : value);
  }

  async delete(property: string): Promise<void> { this.values.delete(property) }
}

class SystemThreadCloud implements ConversationServersA2aChannelSource, ConversationServersA2aMessageSource {
  readonly rows: ConversationServersA2aMessage[] = [];
  threadRootFetchCount = 0;

  async list(): Promise<Array<{ id: string; visibility?: string; orgId?: string | null; joined?: boolean }>> {
    return [{ id: 'server-1', visibility: 'organization', orgId: 'org-1' }];
  }

  async channels(): Promise<Array<{ id: string; kind: string }>> { return [{ id: 'general', kind: 'text' }] }

  async listChannelAgents(): Promise<Array<{ registrationId: string; localAgentId: string; displayName: string }>> { return [] }

  post(id: string, overrides: Partial<ConversationServersA2aMessage> = {}): void {
    this.rows.push({
      id, serverId: 'server-1', channelId: 'general', seq: this.rows.length + 1,
      authorUserId: 'person-1', authorAgentId: null, kind: 'text', body: 'hello', mentions: [],
      createdAt: '2026-12-01T20:00:00.000Z', editedAt: null, threadRootId: null,
      replyCount: 0, reactions: [], pinnedAt: null, agentCard: null, recipientAgentId: null,
      originDeviceId: null, clientMessageId: null, a2aHopCount: null, systemKind: null, maxHops: null,
      recipient: null, ...overrides,
    });
  }

  async listAfter(_serverId: string, _channelId: string, after: number): Promise<ConversationServersA2aMessagePage> {
    return { messages: this.rows.filter(row => row.seq > after), hasMore: false, latestSeq: this.rows.length };
  }

  async getThreadRoot(_serverId: string, _channelId: string, threadRootId: string): Promise<ConversationServersA2aMessage | null> {
    this.threadRootFetchCount++;
    return this.rows.find(row => row.id === threadRootId) ?? null;
  }
}

class LocalRegistrar {
  private readonly registrations = [{ registrationId: 'reg-writer', orgId: 'org-1', localAgentId: 'writer', displayName: 'Writer' }];

  isReady(): boolean { return true }
  registrationsInOrg(orgId: string) { return this.registrations.filter(item => item.orgId === orgId) }
  async lookup(registrationId: string): Promise<ConversationServersA2aRegistrationResult> {
    const registration = this.registrations.find(item => item.registrationId === registrationId);
    return registration ? { status: 'mine', localAgentId: registration.localAgentId } : { status: 'not_mine' };
  }
}

class InboundSink implements ConversationServersA2aInboundSink {
  readonly enqueued: Array<Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0]> = [];
  async receiveRemoteA2a(envelope: Parameters<ConversationServersA2aInboundSink['receiveRemoteA2a']>[0]): Promise<'queued'> {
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

class SystemThreadFixture {
  readonly cloud = new SystemThreadCloud();
  readonly sink = new InboundSink();
  readonly scheduler = new ManualScheduler();
  readonly lines: string[] = [];
  readonly cursors: ConversationServerA2aCursorRepository;
  readonly listener: ConversationServersA2aListener;

  constructor() {
    const settings = new MemorySettings();
    const registrar = new LocalRegistrar();
    const threads = new ConversationServerA2aThreadLedgerRepository(settings, () => 'local-thread');
    const humanThreads = new ConversationServersHumanThreadRepository(settings);
    const log = new ConversationServersHumanMessageLog({ log: (line: string) => { this.lines.push(line) } });
    this.cursors = new ConversationServerA2aCursorRepository(settings);
    const delivery = new ConversationServersHumanMessageDelivery({
      localRegistrations: registrar,
      threads,
      humanThreads,
      inboundSink: this.sink,
      log,
    });

    this.listener = new ConversationServersA2aListener({
      messageSource: this.cloud,
      channelSource: this.cloud,
      localRegistrations: registrar,
      deviceId: 'test-device',
      cursors: this.cursors,
      dedupe: new ConversationServerA2aDedupeRepository(settings),
      threads,
      skips: new ConversationServerA2aSkipLedgerRepository(settings),
      inboundSink: this.sink,
      skipNoticeSink: { surfaceRemoteA2aSkipNotice: async() => undefined },
      scheduler: this.scheduler,
      watchPolicy: new ConversationServersHumanScopeWatchPolicy(registrar),
      humanRows: new ConversationServersHumanChannelRowHandler({
        roster: new ConversationServersChannelMentionRoster(registrar, this.cloud),
        humanThreads,
        delivery,
        log,
      }),
    });
  }

  stop(): void { this.listener.stop() }
}

let activeFixture: SystemThreadFixture | undefined;
afterEach(() => {
  activeFixture?.stop();
  activeFixture = undefined;
});

describe('System-rooted conversation threads', () => {
  it('skips a system-rooted reply, advances the cursor, and does not retry root lookup', async() => { // risk: listener availability; non-dispatching system roots must not hold the cursor or wake an agent
    activeFixture = new SystemThreadFixture();
    const { cloud, sink, lines, listener, cursors, scheduler } = activeFixture;
    await listener.onConnected();
    cloud.post('system-root', {
      kind: 'system', authorKind: 'system', systemKind: 'a2a_hop_limit', maxHops: 10,
      body: 'Agent response stopped at the hop limit.',
    });
    cloud.post('system-root-reply', { threadRootId: 'system-root', body: '@writer please continue this thread' });

    await listener.onChannelChanged('general');

    expect(sink.enqueued).toHaveLength(0);
    expect(await cursors.load('server-1', 'general')).toBe(2);
    expect(cloud.threadRootFetchCount).toBe(1);
    expect(lines).toContain('[A2A] Thread root ignored (system author, general/system-root)');
    expect(scheduler.scheduledCount).toBe(0);

    await listener.onChannelChanged('general');

    expect(await cursors.load('server-1', 'general')).toBe(2);
    expect(cloud.threadRootFetchCount).toBe(1);
    expect(lines).toContain('[A2A] Thread root ignored (system author, general/system-root)');
  });
});
