// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import {
  ConversationServersA2aListener,
  type ConversationServersA2aRegistrationResult,
  type ConversationServersA2aScheduledTask,
  type ConversationServersA2aScheduler,
} from '../../../../main/cloud/ConversationServersA2aListener';
import { ConversationAgentDmSameDevicePolicy } from '../../../../main/cloud/ConversationServersA2aOwnDevicePolicy';
import { ConversationAgentDmChannelSource, ConversationAgentDmMessageSource, type ConversationAgentDmReader } from '../../../../main/cloud/ConversationAgentDmSources';
import { ConversationAgentDmCatchUpPoller } from '../../../../main/cloud/ConversationAgentDmCatchUpPoller';
import { ConversationAgentDmDeliveryLog } from '../../../../main/cloud/ConversationServersA2aDeliveryObserver';
import { ConversationServersA2aCompositeListener } from '../../../../main/cloud/ConversationServersA2aCompositeListener';
import { ConversationServersA2aRuntime, type ConversationServersA2aRetryScheduler } from '../../../../main/cloud/ConversationServersA2aRuntime';
import { ConversationAgentRegistrar } from '../../../../main/cloud/ConversationAgentRegistrar';
import { ConversationAgentDmCursorRepository } from '../../../services/ConversationAgentDmCursorRepository';
import {
  ConversationServerA2aDedupeRepository,
  ConversationServerA2aSkipLedgerRepository,
  ConversationServerA2aThreadLedgerRepository,
  type ConversationServerA2aCursorSettings,
} from '../../../services/ConversationServerA2aCursorRepository';
import type { A2aInboundEnvelope, AgentDmMessagesPage, AgentDmSummary, ConversationA2aMessage, RemoteA2aSkipNotice } from '../../../../shared/conversationServerA2a';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {}, BrowserWindow: { getAllWindows: () => [] } }));

const MY_DEVICE = 'imac-device';
const remoteCard = { registrationId: 'mac-a-sulla', displayName: 'Sulla', ownerDisplayName: 'Jo', deviceId: 'mac-a-device', deviceLabel: 'Mac A' };

class MemorySettings implements ConversationServerA2aCursorSettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> { return this.values.has(property) ? this.values.get(property) : defaultValue }
  async set(property: string, value: unknown, cast?: string): Promise<void> { this.values.set(property, cast === 'json' ? JSON.parse(JSON.stringify(value)) : value) }
  async delete(property: string): Promise<void> { this.values.delete(property) }
}

/** Cloud routes 3 and 4 in memory: the only fake is the network boundary. */
class FakeDmCloud implements ConversationAgentDmReader {
  readonly dms = new Map<string, ConversationA2aMessage[]>();
  listCalls = 0;

  post(dmId: string, id: string, overrides: Partial<ConversationA2aMessage> = {}): void {
    const messages = this.dms.get(dmId) ?? [];
    messages.push({
      id, dmId, orgId: 'org-1', seq: messages.length + 1, authorUserId: 'remote-user', authorAgentId: remoteCard.registrationId,
      kind: 'a2a', body: `body ${ id }`, createdAt: '2026-12-01T02:41:55.000Z', threadRootId: null, agentCard: remoteCard,
      recipientAgentId: 'imac-sulla', originDeviceId: remoteCard.deviceId, clientMessageId: `client-${ id }`, a2aHopCount: 1,
      systemKind: null, maxHops: null, recipient: { registrationId: 'imac-sulla', displayName: 'Sulla' }, ...overrides,
    } as ConversationA2aMessage);
    this.dms.set(dmId, messages);
  }

  async listDms(): Promise<AgentDmSummary[]> {
    this.listCalls++;
    return [...this.dms.entries()].map(([dmId, messages]) => ({ dmId, orgId: 'org-1', agents: [] as any, latestSeq: messages.length }));
  }

  async dmMessages(dmId: string, options: { after?: number; limit?: number } = {}): Promise<AgentDmMessagesPage> {
    const all = this.dms.get(dmId) ?? [];
    const newer = all.filter(message => message.seq > (options.after ?? 0));
    const limit = options.limit ?? 50;
    return { messages: newer.slice(0, limit), hasMore: newer.length > limit, latestSeq: all.length };
  }
}

/** Durable inbox boundary: enqueues once per Cloud message id, like AgentInbox's unique message id. */
class RecordingInbox {
  readonly delivered: A2aInboundEnvelope[] = [];
  readonly notices: RemoteA2aSkipNotice[] = [];
  async receiveRemoteA2a(envelope: A2aInboundEnvelope | unknown): Promise<'queued' | 'duplicate'> {
    const inbound = envelope as A2aInboundEnvelope;
    if (this.delivered.some(item => item.cloudMessageId === inbound.cloudMessageId)) return 'duplicate';
    this.delivered.push(inbound);
    return 'queued';
  }
  async surfaceRemoteA2aSkipNotice(notice: RemoteA2aSkipNotice): Promise<void> { this.notices.push(notice) }
}

/** Captures scheduled callbacks so a test fires the poll tick instead of sleeping. */
class ManualScheduler implements ConversationServersA2aScheduler {
  readonly tasks: Array<{ callback: () => void; delayMs: number; cancelled: boolean }> = [];
  schedule(callback: () => void, delayMs: number): ConversationServersA2aScheduledTask {
    const task = { callback, delayMs, cancelled: false };
    this.tasks.push(task);
    return { cancel: () => { task.cancelled = true } };
  }
  pending() { return this.tasks.filter(task => !task.cancelled) }
  async fireNext(): Promise<void> {
    const task = this.pending().at(-1);
    if (!task) throw new Error('no scheduled poll');
    task.cancelled = true;
    task.callback();
    await vi.waitFor(() => expect(this.pending().length).toBeGreaterThan(0));
  }
}

class LocalRegistrations {
  async lookup(id: string): Promise<ConversationServersA2aRegistrationResult> {
    return id === 'imac-sulla' ? { status: 'mine', localAgentId: 'sulla' } : { status: 'not_mine' };
  }
}

class LogCapture {
  readonly lines: string[] = [];
  readonly warnings: string[] = [];
  log = (line: string) => { this.lines.push(line) };
  warn = (line: string) => { this.warnings.push(line) };
}

function build(cloud = new FakeDmCloud(), settings = new MemorySettings()) {
  const inbox = new RecordingInbox();
  const logs = new LogCapture();
  const cursors = new ConversationAgentDmCursorRepository(settings);
  const registrations = new LocalRegistrations();
  const listener = new ConversationServersA2aListener({
    messageSource: new ConversationAgentDmMessageSource(cloud),
    channelSource: new ConversationAgentDmChannelSource(cloud, cursors),
    localRegistrations: registrations,
    ownDevicePolicy: new ConversationAgentDmSameDevicePolicy(registrations),
    deviceId: MY_DEVICE,
    cursors,
    dedupe: new ConversationServerA2aDedupeRepository(settings),
    threads: new ConversationServerA2aThreadLedgerRepository(settings, (() => { let n = 0; return () => `thread-${ ++n }` })()),
    skips: new ConversationServerA2aSkipLedgerRepository(settings),
    inboundSink: inbox,
    skipNoticeSink: inbox,
    scheduler: new ManualScheduler(),
    deliveryObserver: new ConversationAgentDmDeliveryLog(logs),
  });
  const scheduler = new ManualScheduler();
  let live = false;
  const poller = new ConversationAgentDmCatchUpPoller({
    reader: cloud, cursors, catchUp: dmId => listener.onChannelChanged(dmId), scheduler,
    liveConnected: () => live, logger: logs,
  });
  return { cloud, settings, inbox, logs, listener, poller, scheduler, setLive: (value: boolean) => { live = value } };
}

describe('Inbound agent DM delivery without a live event', () => {
  it('dispatches the first message of a never-seen DM on the next poll, once, and logs it', async() => { // risk: lost DMs; the iMac never ran 991074ab because no agent-dms event ever arrived
    const { cloud, settings, inbox, logs, listener, poller, scheduler } = build();
    await listener.onConnected(); // startup catch-up on an empty account primes the baseline
    poller.start();

    cloud.post('dm-6554', 'msg-991074ab');
    cloud.post('dm-other', 'msg-not-mine', { recipientAgentId: 'someone-elses-agent' });
    await scheduler.fireNext();

    expect(inbox.delivered.map(item => [item.channelId, item.cloudMessageId, item.seq, item.recipientRegistrationId]))
      .toEqual([['dm-6554', 'msg-991074ab', 1, 'imac-sulla']]);
    expect(settings.values.get('conversationServersA2aCursor:agent-dm:dm-6554')).toBe(1);
    expect(logs.lines).toContain('[AgentDM] Dispatched inbound DM dm=dm-6554 msg=msg-991074ab seq=1 to registration=imac-sulla (local agent sulla, inbox queued)');
    expect(logs.lines).toContain('[AgentDM] Skipped inbound DM dm=dm-other msg=msg-not-mine seq=1: recipient registration someone-elses-agent is not on this device');

    await scheduler.fireNext();
    expect(inbox.delivered).toHaveLength(1);
    poller.stop();
  });

  it('catches up DMs that arrived while the listener was down exactly once, even racing a live event', async() => { // risk: duplicate execution or offline loss
    const settings = new MemorySettings();
    const cloud = new FakeDmCloud();
    const first = build(cloud, settings);
    await first.listener.onConnected(); // an earlier session listed DMs (baseline exists)
    first.listener.stop();

    cloud.post('dm-a', 'a1');
    cloud.post('dm-a', 'a2', { threadRootId: 'a1', a2aHopCount: 2 });
    cloud.post('dm-b', 'b1');
    const { inbox, listener, poller } = build(cloud, settings);

    const [found] = await Promise.all([poller.pollOnce(), listener.onChannelChanged('dm-a')]);

    expect(found).toBe(2);
    expect(inbox.delivered.map(item => item.cloudMessageId).sort()).toEqual(['a1', 'a2', 'b1']);
    expect(await poller.pollOnce()).toBe(0);
    expect(inbox.delivered).toHaveLength(3);
  });

  it('polls every 5 s while live events are down and backs off to a 30 s safety net while they are up', async() => { // risk: delivery latency; DMs must land within ~10 s without a live socket
    const { poller, scheduler, setLive } = build();
    poller.start();
    expect(scheduler.pending().map(task => task.delayMs)).toEqual([5_000]);
    setLive(true);
    await scheduler.fireNext();
    expect(scheduler.pending().map(task => task.delayMs)).toEqual([30_000]);
    poller.stop();
    expect(scheduler.pending()).toHaveLength(0);
  });
});

class RecordingRetryScheduler implements ConversationServersA2aRetryScheduler {
  readonly callbacks: Array<() => void | Promise<void>> = [];
  schedule(callback: () => void | Promise<void>, _delayMs: number): { cancel(): void } {
    this.callbacks.push(callback);
    return { cancel: () => undefined };
  }
}

describe('Inbound agent DM listener lifecycle', () => {
  it('starts the listener and its DM poll on the retry after a vault-locked first sync, then delivers a later DM', async() => { // risk: availability; both Macs boot with the vault locked
    const { cloud, inbox, listener, poller, scheduler } = build();
    const logs = new LogCapture();
    const retries = new RecordingRetryScheduler();
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async(orgId, localAgentId, displayName) => ({ registrationId: 'imac-sulla', orgId, ownerUserId: 'me', deviceId: MY_DEVICE, localAgentId, displayName, status: 'active' }),
      archiveAgent: async() => undefined,
    }, { listEnabledRoutableAgents: async() => [{ localAgentId: 'sulla', displayName: 'Sulla' }] }, { listOrgIds: async() => ['org-1'] });
    let vaultLocked = true;
    const noop = () => () => undefined;
    const runtime = new ConversationServersA2aRuntime({
      registrarFactory: { create: async() => { if (vaultLocked) throw new Error('Waiting for the vault to be unlocked.'); return registrar } },
      listenerFactory: { create: async() => new ConversationServersA2aCompositeListener(
        { start() {}, stop() {}, onConnected: async() => undefined, onServersChanged: async() => undefined, onChannelChanged: async() => undefined },
        listener,
        poller,
      ) },
      registrarProvider: { set: () => undefined },
      bridge: { onChannelChanged: noop, onServersChanged: noop, notifyServersChanged: () => undefined },
      connected: { onConnected: noop },
      agentChanges: { onRoutableAgentsChanged: noop },
      isSignedIn: () => true,
      logger: logs,
      retryScheduler: retries,
    });

    await runtime.start();
    expect(poller.isRunning()).toBe(false);
    expect(retries.callbacks).toHaveLength(1);

    vaultLocked = false;
    await retries.callbacks[0]();
    expect(poller.isRunning()).toBe(true);
    expect(logs.lines.some(line => line.startsWith('[CloudLifecycle] A2A inbound listener started (servers): 1 registration(s)'))).toBe(true);

    cloud.post('dm-new', 'late-dm');
    await scheduler.fireNext();
    expect(inbox.delivered.map(item => item.cloudMessageId)).toEqual(['late-dm']);
    await runtime.stop();
    expect(poller.isRunning()).toBe(false);
  });
});
