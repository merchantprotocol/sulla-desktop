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
import { AgentDmCloudError } from '../../../../main/cloud/AgentDmCloudError';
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
  /** DMs Cloud now answers 404 for (an owner left the DM's org/server). */
  readonly gone = new Set<string>();
  readonly readLog: string[] = [];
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
    this.readLog.push(dmId);
    if (this.gone.has(dmId)) throw new AgentDmCloudError('dm_not_found', 404);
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

function build(cloud = new FakeDmCloud(), settings = new MemorySettings(), now: () => number = Date.now) {
  const inbox = new RecordingInbox();
  const logs = new LogCapture();
  const cursors = new ConversationAgentDmCursorRepository(settings);
  const registrations = new LocalRegistrations();
  const listener = new ConversationServersA2aListener({
    messageSource: new ConversationAgentDmMessageSource(cloud, cursors),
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
    now,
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

describe('Inbound agent DM org/server scope', () => {
  it('carries the DM\'s server scope from Cloud into the delivered envelope', async() => { // risk: data accuracy; the receiving chat must show which org/server a DM came through (D14)
    const { cloud, inbox, listener } = build();
    await listener.onConnected();
    cloud.post('dm-s', 'msg-s1', { orgId: null, scopeType: 'server', scopeId: 'srv-guild', scopeName: 'Design Guild' } as Partial<ConversationA2aMessage>);
    await listener.onChannelChanged('dm-s');

    expect(inbox.delivered.map(item => [item.cloudMessageId, item.scope])).toEqual([
      ['msg-s1', { scopeType: 'server', scopeId: 'srv-guild', scopeName: 'Design Guild' }],
    ]);
  });

  it('retires a DM that answers 404 from catch-up for good, even while Cloud still lists it ahead of the cursor', async() => { // risk: runaway retries; a DM whose owner left its org/server must stop being polled
    const { cloud, inbox, listener, poller } = build();
    await listener.onConnected();
    cloud.post('dm-left', 'msg-l1');
    cloud.post('dm-ok', 'msg-ok1');
    cloud.gone.add('dm-left');

    expect(await poller.pollOnce()).toBe(2);
    expect(inbox.delivered.map(item => item.cloudMessageId)).toEqual(['msg-ok1']);
    cloud.readLog.length = 0;

    // listDms still reports dm-left at seq 1 above its cursor; it must not be pending or read again.
    expect(await poller.pollOnce()).toBe(0);
    await listener.onConnected();
    expect(cloud.readLog).not.toContain('dm-left');
  });

  it('drops a DM from the watched list the moment it answers 404, so the next change event does not reread it', async() => { // risk: runaway reads; a gone DM must leave the live view at once, not on the next full refresh
    const { cloud, inbox, listener } = build();
    await listener.onConnected();
    cloud.post('dm-left', 'msg-l1');
    cloud.post('dm-ok', 'msg-ok1');
    await listener.onChannelChanged('dm-ok'); // a new DM: refreshes the watched list with both DMs
    cloud.gone.add('dm-left');

    await listener.onChannelChanged('dm-left');
    const watched = () => [...((listener as any).watchedChannelsCache as Map<string, { channelId: string }>).values()].map(channel => channel.channelId);
    expect(watched()).toEqual(['dm-ok']);

    cloud.readLog.length = 0;
    await listener.onChannelChanged('dm-left');
    expect(cloud.readLog).toEqual([]);
    expect(inbox.delivered.map(item => item.cloudMessageId)).toEqual(['msg-ok1']);
  });

  it('names the org from orgId when Cloud predates scopes', async() => { // risk: data accuracy; older Cloud must still show the org on the card
    const { cloud, inbox, listener } = build();
    await listener.onConnected();
    cloud.post('dm-o', 'msg-o1');
    await listener.onChannelChanged('dm-o');

    expect(inbox.delivered[0].scope).toEqual({ scopeType: 'org', scopeId: 'org-1', scopeName: null });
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

/** Counts message reads per DM and can fail reads or hide rows, like a flaky or inconsistent Cloud. */
class FlakyDmCloud extends FakeDmCloud {
  readonly reads = new Map<string, number>();
  failingDms = new Set<string>();
  failList = false;
  /** Cloud reports a sequence this many rows above the readable rows (a deleted or unreadable tail). */
  readonly hiddenTail = new Map<string, number>();

  async listDms(): Promise<AgentDmSummary[]> {
    if (this.failList) { this.listCalls++; throw new Error('Cloud 503') }
    const dms = await super.listDms();
    return dms.map(dm => ({ ...dm, latestSeq: dm.latestSeq + (this.hiddenTail.get(dm.dmId) ?? 0) }));
  }

  async dmMessages(dmId: string, options: { after?: number; limit?: number } = {}): Promise<AgentDmMessagesPage> {
    this.reads.set(dmId, (this.reads.get(dmId) ?? 0) + 1);
    if (this.failingDms.has(dmId)) throw new Error('Cloud 500 reading dm');
    const page = await super.dmMessages(dmId, options);
    return { ...page, latestSeq: page.latestSeq + (this.hiddenTail.get(dmId) ?? 0) };
  }
}

/** Fires poll ticks on a fake clock: each tick advances `now` by the scheduled delay. */
class ClockedPoll {
  now = 0;
  scheduler!: ManualScheduler;
  async tick(): Promise<void> {
    const next = this.scheduler.pending().at(-1);
    if (!next) throw new Error('no scheduled poll');
    this.now += next.delayMs;
    await this.scheduler.fireNext();
  }
}

function buildClocked(cloud: FlakyDmCloud) {
  const clock = new ClockedPoll();
  const parts = build(cloud, new MemorySettings(), () => clock.now);
  clock.scheduler = parts.scheduler;
  const poller = new ConversationAgentDmCatchUpPoller({
    reader: cloud, cursors: new ConversationAgentDmCursorRepository(parts.settings), catchUp: dmId => parts.listener.onChannelChanged(dmId),
    scheduler: parts.scheduler, liveConnected: () => false, logger: parts.logs, now: () => clock.now,
  });
  return { ...parts, poller, clock };
}

describe('Inbound agent DM catch-up poll under a stuck or flaky Cloud', () => {
  it('backs off a DM whose reads keep failing: bounded reads and log lines over 60 ticks, then delivers once it recovers', async() => { // risk: Cloud load + log spam; a stuck DM was re-read and logged every 5 s forever
    const cloud = new FlakyDmCloud();
    const { listener, poller, inbox, logs, clock } = buildClocked(cloud);
    await listener.onConnected();
    cloud.post('dm-stuck', 'stuck-1');
    cloud.failingDms.add('dm-stuck');
    poller.start();

    for (let i = 0; i < 60; i++) await clock.tick(); // 5 minutes of 5 s ticks

    // 5,10,20,40,60,60,60 s backoff gives about 8 reads in 300 s, not 60 (the listener retries on its own scheduler, not fired here).
    expect(cloud.reads.get('dm-stuck')).toBeLessThanOrEqual(10);
    expect(logs.lines.filter(line => line.startsWith('[AgentDM] Catch-up poll ran:')).length).toBeLessThanOrEqual(2);
    expect(logs.warnings.filter(line => line.includes('dm=dm-stuck'))).toHaveLength(1);
    expect(inbox.delivered).toHaveLength(0);

    cloud.failingDms.clear();
    for (let i = 0; i < 13; i++) await clock.tick(); // past the 60 s cap
    expect(inbox.delivered.map(item => item.cloudMessageId)).toEqual(['stuck-1']);
    poller.stop();
  });

  it('stop() then start() while a tick is in flight leaves exactly one poll timer chain', async() => { // risk: Cloud load; duplicated chains doubled the poll rate on every restart
    const cloud = new FlakyDmCloud();
    const { poller, scheduler } = buildClocked(cloud);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve });
    const listDms = cloud.listDms.bind(cloud);
    cloud.listDms = async() => { await gate; return listDms() };

    poller.start();
    const first = scheduler.pending()[0];
    first.cancelled = true;
    first.callback(); // tick is now awaiting the gated listDms
    poller.stop();
    poller.start();
    release();
    await vi.waitFor(() => expect(cloud.listCalls).toBe(1));
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(scheduler.pending()).toHaveLength(1);
    poller.stop();
    expect(scheduler.pending()).toHaveLength(0);
  });

  it('a failed DM listing is retried next tick and the pending DM is delivered exactly once after recovery', async() => { // risk: lost or duplicate DMs across a Cloud outage
    const cloud = new FlakyDmCloud();
    const { listener, poller, inbox, logs, clock } = buildClocked(cloud);
    await listener.onConnected();
    poller.start();
    cloud.post('dm-1', 'during-outage');
    cloud.failList = true;
    await clock.tick();
    await clock.tick();
    expect(inbox.delivered).toHaveLength(0);
    expect(logs.warnings.filter(line => line.includes('could not list DMs'))).toHaveLength(1);

    cloud.failList = false;
    await clock.tick();
    await clock.tick();
    await clock.tick();
    expect(inbox.delivered.map(item => item.cloudMessageId)).toEqual(['during-outage']);
    poller.stop();
  });

  it('delivers a row that becomes readable after Cloud bumped its sequence, instead of skipping it', async() => { // risk: lost DMs; Cloud can bump latestSeq before the row is readable (commit/replication lag)
    const cloud = new FlakyDmCloud();
    const { listener, poller, inbox, logs, clock } = buildClocked(cloud);
    await listener.onConnected();
    cloud.post('dm-lag', 'real-1');
    poller.start();
    await clock.tick();
    expect(inbox.delivered.map(item => item.cloudMessageId)).toEqual(['real-1']);

    cloud.hiddenTail.set('dm-lag', 1); // Cloud says seq 2 exists, but the row is not readable yet
    for (let i = 0; i < 4; i++) await clock.tick(); // ~20 s of empty pages with the sequence ahead
    cloud.hiddenTail.set('dm-lag', 0);
    cloud.post('dm-lag', 'late-2'); // the row lands at seq 2 well inside 60 s
    for (let i = 0; i < 6; i++) await clock.tick();

    expect(inbox.delivered.map(item => item.cloudMessageId)).toEqual(['real-1', 'late-2']);
    expect(logs.lines.some(line => line.includes('Cloud sequence ahead of readable rows'))).toBe(false);
    poller.stop();
  });

  it('skips a sequence gap only after it persists for 60 s, once, stops re-reading it, and still delivers the next real row', async() => { // risk: data accuracy; never drop a real row, never spin on a phantom one
    const cloud = new FlakyDmCloud();
    const { listener, poller, inbox, logs, settings, clock } = buildClocked(cloud);
    await listener.onConnected();
    cloud.post('dm-gap', 'real-1');
    cloud.hiddenTail.set('dm-gap', 1); // Cloud says seq 2 exists, but no row 2 is ever readable
    poller.start();
    const cursor = () => settings.values.get('conversationServersA2aCursor:agent-dm:dm-gap');
    const skipLines = () => logs.lines.filter(line => line === '[AgentDM] Skipped inbound DM dm=dm-gap msg=- seq=2: Cloud sequence ahead of readable rows (no row to deliver)');

    await clock.tick(); // delivers real-1
    await clock.tick(); // first sees the gap
    const firstSeenAt = clock.now;
    while (clock.now - firstSeenAt < 55_000) await clock.tick();
    expect(inbox.delivered.map(item => item.cloudMessageId)).toEqual(['real-1']);
    expect(cursor()).toBe(1); // not skipped before 60 s
    expect(skipLines()).toHaveLength(0);

    while (clock.now - firstSeenAt < 130_000) await clock.tick();
    expect(cursor()).toBe(2);
    expect(skipLines()).toHaveLength(1);

    const readsAfterSkip = cloud.reads.get('dm-gap');
    for (let i = 0; i < 5; i++) await clock.tick();
    expect(cloud.reads.get('dm-gap')).toBe(readsAfterSkip);

    // The next real row lands at seq 3 (seq 2 stays a gap); Cloud's sequence is now 3.
    cloud.post('dm-gap', 'real-3', { seq: 3 });
    await clock.tick();
    expect(inbox.delivered.map(item => item.cloudMessageId)).toEqual(['real-1', 'real-3']);
    expect(skipLines()).toHaveLength(1);
    poller.stop();
  });
});
