// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import {
  ConversationServersA2aListener,
  type ConversationServersA2aRegistrationResult,
  type ConversationServersA2aScheduledTask,
  type ConversationServersA2aScheduler,
} from '../ConversationServersA2aListener';
import { ConversationAgentDmSameDevicePolicy } from '../ConversationServersA2aOwnDevicePolicy';
import { ConversationAgentDmChannelSource, ConversationAgentDmMessageSource, type ConversationAgentDmReader } from '../ConversationAgentDmSources';
import { ConversationAgentDmHumanRowHandler, ConversationAgentDmParticipantDirectory } from '../ConversationAgentDmHumanRowHandler';
import { ConversationServersHumanMessageDelivery, ConversationServersHumanMessageLog } from '../ConversationServersHumanMessageDelivery';
import { ConversationServersHumanThreadRepository } from '../ConversationServersHumanThreadRepository';
import { ConversationAgentDmCursorRepository } from '../../../agent/services/ConversationAgentDmCursorRepository';
import {
  ConversationServerA2aDedupeRepository,
  ConversationServerA2aSkipLedgerRepository,
  ConversationServerA2aThreadLedgerRepository,
  type ConversationServerA2aCursorSettings,
} from '../../../agent/services/ConversationServerA2aCursorRepository';
import { AgentInbox, type AgentInboxClaim, type AgentInboxEntry, type AgentInboxRepository, type AgentInboxTarget } from '../../../agent/services/AgentInbox';
import { BackendGraphWebSocketService } from '../../../agent/services/BackendGraphWebSocketService';
import { ReceiverRunGuard } from '../../../agent/services/ReceiverRunGuard';
import type { AgentDmMessagesPage, AgentDmParticipant, AgentDmSummary, ConversationA2aMessage } from '../../../shared/conversationServerA2a';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const MY_DEVICE = 'my-device';
const localAgent: AgentDmParticipant = { registrationId: 'local-registration', displayName: 'Local Agent', ownerUserId: 'me', ownerDisplayName: 'Morgan', deviceId: MY_DEVICE, deviceLabel: 'My Mac' };
const remoteAgent: AgentDmParticipant = { registrationId: 'remote-registration', displayName: 'Remote Agent', ownerUserId: 'jordan', ownerDisplayName: 'Jordan', deviceId: 'remote-device', deviceLabel: 'Studio Mac' };
const remoteCard = { registrationId: remoteAgent.registrationId, displayName: 'Remote Agent', ownerDisplayName: 'Jordan', deviceId: 'remote-device', deviceLabel: 'Studio Mac' };

type DmRow = Record<string, unknown> & { id: string; seq: number };

class MemorySettings implements ConversationServerA2aCursorSettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> { return this.values.has(property) ? this.values.get(property) : defaultValue }
  async set(property: string, value: unknown, cast?: string): Promise<void> { this.values.set(property, cast === 'json' ? JSON.parse(JSON.stringify(value)) : value) }
  async delete(property: string): Promise<void> { this.values.delete(property) }
}

/** In-memory Cloud for DM routes 3 and 4, with the additive authorKind / recipientAgentId DTO fields. */
class FakeDmCloud implements ConversationAgentDmReader {
  readonly dms = new Map<string, DmRow[]>();

  /** A person's message (POST .../agent-dms/:dmId/human-messages). */
  human(dmId: string, id: string, recipientAgentId: string, overrides: Record<string, unknown> = {}): void {
    this.add(dmId, {
      id, kind: 'text', authorKind: 'human', authorUserId: 'jordan', authorAgentId: null, body: `please help ${ id }`,
      recipientAgentId, agentCard: null, originDeviceId: null, clientMessageId: `client-${ id }`, a2aHopCount: null, ...overrides,
    });
  }

  /** An agent's DM message (route 2). */
  agent(dmId: string, id: string, overrides: Record<string, unknown> = {}): void {
    this.add(dmId, {
      id, kind: 'a2a', authorKind: 'agent', authorUserId: 'jordan', authorAgentId: remoteCard.registrationId, body: `agent ${ id }`,
      recipientAgentId: localAgent.registrationId, agentCard: remoteCard, originDeviceId: remoteCard.deviceId,
      clientMessageId: `client-${ id }`, a2aHopCount: 1, ...overrides,
    });
  }

  private add(dmId: string, fields: Record<string, unknown>): void {
    const rows = this.dms.get(dmId) ?? [];
    const id = fields.id;
    if (typeof id !== 'string') throw new Error('DM test messages require a string id');
    const sequence = fields.seq;
    const row = {
      dmId, orgId: 'org-1', seq: rows.length + 1, createdAt: '2026-12-01T20:00:00.000Z', threadRootId: null,
      systemKind: null, maxHops: null, recipient: null, ...fields, id,
      seq: typeof sequence === 'number' ? sequence : rows.length + 1,
    } satisfies DmRow;
    this.dms.set(dmId, [...rows, row]);
  }

  async listDms(): Promise<AgentDmSummary[]> {
    return [...this.dms.entries()].map(([dmId, rows]) => ({ dmId, orgId: 'org-1', agents: [localAgent, remoteAgent], latestSeq: rows.length }));
  }

  async dmMessages(dmId: string, options: { after?: number; limit?: number } = {}): Promise<AgentDmMessagesPage> {
    const rows = this.dms.get(dmId) ?? [];
    const newer = rows.filter(row => row.seq > (options.after ?? 0));
    return { messages: newer as unknown as ConversationA2aMessage[], hasMore: false, latestSeq: rows.length };
  }
}

class MemoryInbox implements AgentInboxRepository {
  readonly rows = new Map<string, AgentInboxEntry>();
  async enqueue(entry: AgentInboxEntry): Promise<boolean> {
    if (this.rows.has(entry.envelope.ids.messageId)) return false;
    this.rows.set(entry.envelope.ids.messageId, entry);
    return true;
  }
  async claim(target: AgentInboxTarget, owner: string): Promise<AgentInboxClaim> { return { owner, target, entries: [] } }
  async renew(): Promise<void> {}
  async acknowledge(): Promise<void> {}
  async acknowledgeIds(): Promise<void> {}
  async release(): Promise<void> {}
  async pendingTargets(): Promise<AgentInboxTarget[]> { return [] }
}

class ManualScheduler implements ConversationServersA2aScheduler {
  schedule(): ConversationServersA2aScheduledTask { return { cancel: () => undefined } }
}

class LocalRegistrations {
  async lookup(id: string): Promise<ConversationServersA2aRegistrationResult> {
    return id === localAgent.registrationId ? { status: 'mine', localAgentId: 'local-agent' } : { status: 'not_mine' };
  }
}

function build() {
  const cloud = new FakeDmCloud();
  const settings = new MemorySettings();
  const inbox = new MemoryInbox();
  const backend = Object.create(BackendGraphWebSocketService.prototype) as any;
  backend.wsService = { send: () => undefined };
  backend.agentInbox = new AgentInbox(inbox, { isRunning: () => false, wake: async() => 'accepted' }, new ReceiverRunGuard(), 8, 30_000, { schedule: () => undefined });
  const inboundSink = { receiveRemoteA2a: (envelope: any) => backend.receiveRemoteA2a(envelope) };
  const cursors = new ConversationAgentDmCursorRepository(settings);
  const threads = new ConversationServerA2aThreadLedgerRepository(settings, (() => { let n = 0; return () => `local-thread-${ ++n }` })());
  const localRegistrations = new LocalRegistrations();
  const participants = new ConversationAgentDmParticipantDirectory();
  const humanThreads = new ConversationServersHumanThreadRepository(settings);
  const lines: string[] = [];
  const log = new ConversationServersHumanMessageLog({ log: (line: string) => { lines.push(line) } });
  const listener = new ConversationServersA2aListener({
    messageSource: new ConversationAgentDmMessageSource(cloud, cursors),
    channelSource: new ConversationAgentDmChannelSource(cloud, cursors, participants),
    localRegistrations,
    ownDevicePolicy: new ConversationAgentDmSameDevicePolicy(localRegistrations),
    deviceId: MY_DEVICE,
    cursors,
    dedupe: new ConversationServerA2aDedupeRepository(settings),
    threads,
    skips: new ConversationServerA2aSkipLedgerRepository(settings),
    inboundSink,
    skipNoticeSink: { surfaceRemoteA2aSkipNotice: notice => backend.surfaceRemoteA2aSkipNotice(notice) },
    scheduler: new ManualScheduler(),
    humanRows: new ConversationAgentDmHumanRowHandler({
      participants,
      humanThreads,
      delivery: new ConversationServersHumanMessageDelivery({ localRegistrations, threads, humanThreads, inboundSink, log }),
      log,
    }),
  });
  return { cloud, inbox, listener, lines };
}

describe('Human messages in agent DMs', () => {
  it('delivers a person\'s DM to the local recipient once, with the other participant as its reply recipient', async() => { // risk: delivery; a human DM must reach its agent once
    const { cloud, inbox, listener, lines } = build();
    await listener.onConnected();
    cloud.human('dm-1', 'h1', localAgent.registrationId);

    await listener.onConnected();
    await listener.onChannelChanged('dm-1');

    expect([...inbox.rows.keys()]).toEqual(['cloud-human:h1:local-agent']);
    const envelope = [...inbox.rows.values()][0].envelope.ids.remoteA2a!;
    expect(envelope).toMatchObject({
      authorKind: 'human', serverId: 'agent-dm', channelId: 'dm-1', threadRootId: 'h1', recipientLocalAgentId: 'local-agent',
      replyRecipientAgentId: remoteAgent.registrationId, sender: { ownerDisplayName: 'Jordan' },
    });
    expect(lines).toContain('[A2A] Human message delivered (dm dm-1, h1, local-agent)');
  });

  it('delivers a human DM scoped to a joined public server to the local recipient', async() => { // risk: delivery; a public-server DM addressed to a local agent must not be refused by visibility
    const { cloud, inbox, listener } = build();
    await listener.onConnected();
    cloud.human('dm-1', 'h-public', localAgent.registrationId, {
      orgId: null, serverId: 'public-server-1', scopeType: 'server', scopeId: 'public-server-1', scopeName: 'Community',
    });

    await listener.onConnected();
    await listener.onChannelChanged('dm-1');

    expect([...inbox.rows.keys()]).toEqual(['cloud-human:h-public:local-agent']);
    expect([...inbox.rows.values()][0].envelope.ids.remoteA2a).toMatchObject({
      authorKind: 'human', recipientLocalAgentId: 'local-agent', scope: { scopeType: 'server', scopeId: 'public-server-1' },
    });
  });

  it('does not deliver a person\'s DM addressed to a participant on another device', async() => { // risk: wrong-recipient execution
    const { cloud, inbox, listener, lines } = build();
    await listener.onConnected();
    cloud.human('dm-1', 'h1', remoteAgent.registrationId);

    await listener.onChannelChanged('dm-1');

    expect(inbox.rows.size).toBe(0);
    expect(lines).toContain(`[A2A] Human message ignored (recipient ${ remoteAgent.registrationId } is not on this device)`);
  });

  it('keeps agent rows in a human-rooted DM thread display-only, while agent-rooted threads still deliver', async() => { // risk: agent<->agent loops on human threads
    const { cloud, inbox, listener } = build();
    await listener.onConnected();
    cloud.human('dm-1', 'h-root', localAgent.registrationId);
    cloud.agent('dm-1', 'agent-reply-in-human-thread', { threadRootId: 'h-root' });
    cloud.agent('dm-1', 'agent-root');

    await listener.onChannelChanged('dm-1');

    expect([...inbox.rows.keys()]).toEqual(['cloud-human:h-root:local-agent', 'cloud-a2a:agent-root']);
  });
});
