// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  A2aBodyPolicy,
  A2aInboundEnvelope,
  A2aSender,
  AgentDmScope,
  ConversationA2aAgentCard,
  RemoteA2aSkipNotice,
} from '../../shared/conversationServerA2a';
import { A2aBodyPolicy as DefaultA2aBodyPolicy } from '../../shared/conversationServerA2a';
import type {
  ConversationServerA2aSkipRecord,
  ConversationServerA2aThreadParticipant,
} from '../../agent/services/ConversationServerA2aCursorRepository';
import type {
  RemoteA2aStopEnvelope,
} from '../../agent/services/AgentInbox';
import { SilentConversationServersA2aDeliveryObserver, type ConversationServersA2aDeliveryObserver } from './ConversationServersA2aDeliveryObserver';
import { ConversationServersA2aEchoOnlyPolicy, ConversationServersA2aRegistrarNotReadyError, type ConversationServersA2aOwnDevicePolicy } from './ConversationServersA2aOwnDevicePolicy';
import { ConversationServersA2aChannelWatchPolicy, type ConversationServersChannelWatchPolicy } from './ConversationServersChannelWatchPolicy';
import { BoundedCatchUpQueue } from './ConversationServersA2aCatchUpQueue';
import { ConversationServersInboundRowClassifier, type ConversationServersHumanRowHandler } from './ConversationServersInboundRowClassifier';

/** Cloud ChannelMessageDto shape, including fields returned as null on system rows. */
export type ConversationServersA2aMessage = {
  id: string;
  serverId: string;
  channelId: string;
  seq: number;
  authorUserId: string;
  authorAgentId: string | null;
  kind: string;
  body: string;
  mentions: string[];
  createdAt: string;
  editedAt: string | null;
  threadRootId: string | null;
  replyCount: number;
  reactions: Array<{ emoji: string; count: number; reactedByMe: boolean }>;
  pinnedAt: string | null;
  agentCard: ConversationA2aAgentCard | null;
  recipientAgentId: string | null;
  originDeviceId: string | null;
  clientMessageId: string | null;
  a2aHopCount: number | null;
  systemKind: string | null;
  maxHops: number | null;
  recipient: { registrationId: string; displayName: string | null } | null;
  /** Agent DMs only: the org/server the DM belongs to. */
  scope?: AgentDmScope | null;
  /** Who wrote the row; absent on older Cloud DTOs (then an agent or system author). */
  authorKind?: 'human' | 'agent' | 'system' | null;
  /** The person's display name when Cloud sends one. */
  authorDisplayName?: string | null;
};

export interface ConversationServersA2aMessagePage {
  messages: ConversationServersA2aMessage[];
  hasMore: boolean;
  latestSeq: number;
  /** The channel no longer exists for this caller (an agent DM whose owner left its scope): stop watching it. */
  gone?: boolean;
}

export interface ConversationServersA2aMessageSource {
  listAfter(
    serverId: string,
    channelId: string,
    after: number,
    options: { includeReplies: true; limit: 100 },
  ): Promise<ConversationServersA2aMessagePage>;
  /** Optional Cloud thread route used to recover authorship for roots predating this device's cursor. */
  getThreadRoot?(serverId: string, channelId: string, threadRootId: string): Promise<ConversationServersA2aMessage | null>;
}

/** Structural match for ConversationServersCloudClient.list() and .channels(). */
export interface ConversationServersA2aChannelSource {
  list(orgId?: string): Promise<Array<{ id: string; visibility?: string; orgId?: string | null; joined?: boolean }>>;
  listJoined?(): Promise<Array<{ id: string; visibility?: string; orgId?: string | null; joined?: boolean }>>;
  channels(serverId: string): Promise<Array<{ id: string; kind: string; private?: boolean }>>;
}

export type ConversationServersA2aRegistrationResult =
  | { status: 'mine'; localAgentId?: string | null }
  | { status: 'not_mine' }
  | { status: 'not_ready' };

/** Registrar lookup is authoritative only after its persisted/current-device snapshot is ready. */
export interface ConversationServersA2aLocalRegistrationLookup {
  lookup(registrationId: string): Promise<ConversationServersA2aRegistrationResult>;
}

export interface ConversationServersA2aCursorRepository {
  load(serverId: string, channelId: string): Promise<number | null>;
  initialize(serverId: string, channelId: string, latestSeq: number): Promise<number>;
  advance(serverId: string, channelId: string, seq: number): Promise<number>;
}

export interface ConversationServersA2aDedupeRepository {
  has(serverId: string, channelId: string, messageId: string): Promise<boolean>;
  remember(serverId: string, channelId: string, messageId: string): Promise<void>;
}

export interface ConversationServersA2aThreadLedgerRepository {
  getOrCreateLocalThreadId(serverId: string, channelId: string, threadRootId: string, localAgentId: string): Promise<string>;
  bindLocalThreadId(serverId: string, channelId: string, threadRootId: string, localAgentId: string, localThreadId: string): Promise<string>;
  rememberLocalThreadParticipant(serverId: string, channelId: string, participant: ConversationServerA2aThreadParticipant): Promise<void>;
  localThreadParticipants(serverId: string, channelId: string, threadRootId: string): Promise<ConversationServerA2aThreadParticipant[]>;
}

export interface ConversationServersA2aSkipLedgerRepository {
  record(serverId: string, channelId: string, record: ConversationServerA2aSkipRecord): Promise<void>;
}

export interface ConversationServersA2aInboundSink {
  receiveRemoteA2a(envelope: A2aInboundEnvelope | RemoteA2aStopEnvelope): Promise<boolean | 'queued' | 'delivered' | 'duplicate'>;
}

export interface ConversationServersA2aSkipNoticeSink {
  surfaceRemoteA2aSkipNotice(notice: RemoteA2aSkipNotice): Promise<void>;
}

export interface ConversationServersA2aScheduledTask { cancel(): void }
export interface ConversationServersA2aScheduler {
  schedule(callback: () => void, delayMs: number): ConversationServersA2aScheduledTask;
}

export class TimeoutConversationServersA2aScheduler implements ConversationServersA2aScheduler {
  schedule(callback: () => void, delayMs: number): ConversationServersA2aScheduledTask {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  }
}

export interface ConversationServersA2aListenerDependencies {
  messageSource: ConversationServersA2aMessageSource;
  channelSource: ConversationServersA2aChannelSource;
  localRegistrations: ConversationServersA2aLocalRegistrationLookup;
  deviceId: string;
  cursors: ConversationServersA2aCursorRepository;
  dedupe: ConversationServersA2aDedupeRepository;
  threads: ConversationServersA2aThreadLedgerRepository;
  skips: ConversationServersA2aSkipLedgerRepository;
  inboundSink: ConversationServersA2aInboundSink;
  skipNoticeSink: ConversationServersA2aSkipNoticeSink;
  bodyPolicy?: A2aBodyPolicy;
  /** Defaults to the v1 self-echo rule; the agent-DM listener injects the same-device-recipient rule. */
  ownDevicePolicy?: ConversationServersA2aOwnDevicePolicy;
  scheduler?: ConversationServersA2aScheduler;
  /** Reports every dispatched or skipped row; the agent-DM listener logs them, channels stay silent. */
  deliveryObserver?: ConversationServersA2aDeliveryObserver;
  /** Which discovered channels are paged. Default: a2a channels only. */
  watchPolicy?: ConversationServersChannelWatchPolicy;
  /** Shared limiter for channel catch-ups. Defaults to four concurrent channels. */
  catchUpQueue?: BoundedCatchUpQueue;
  /** The human-message path; without it human rows stay display-only (the v1 behavior). */
  humanRows?: ConversationServersHumanRowHandler;
  rowClassifier?: ConversationServersInboundRowClassifier;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  /** How long an empty page with Cloud's sequence ahead must persist before the gap is skipped. Default 60 s. */
  sequenceGapSkipAfterMs?: number;
  now?: () => number;
}

interface WatchedChannel { serverId: string; channelId: string; orgId: string | null }
interface ChannelRun { dirty: boolean; promise: Promise<void> }
interface RetryState { task: ConversationServersA2aScheduledTask }
interface SequenceGap { cursor: number; latestSeq: number; firstSeenAt: number }

/**
 * Remembers channels whose final page was empty although Cloud's sequence was ahead of the cursor.
 * Cloud can bump the sequence before the row is readable (commit or replication lag), so a gap is only
 * skippable once the same condition still holds on a later catch-up, at least `skipAfterMs` after it was
 * first seen, and only up to the sequence seen both times.
 */
export class ConversationServersA2aSequenceGapTracker {
  private readonly gaps = new Map<string, SequenceGap>();

  constructor(private readonly skipAfterMs: number, private readonly now: () => number) {}

  /** Records the observation; returns the sequence to skip to once the gap has persisted long enough, else null. */
  observe(key: string, cursor: number, latestSeq: number): number | null {
    const gap = this.gaps.get(key);
    const now = this.now();
    if (!gap || gap.cursor !== cursor) {
      this.gaps.set(key, { cursor, latestSeq, firstSeenAt: now });
      return null;
    }
    if (now - gap.firstSeenAt < this.skipAfterMs) return null;
    this.gaps.delete(key);
    return Math.min(gap.latestSeq, latestSeq);
  }

  clear(key: string): void { this.gaps.delete(key) }
}
const DISCOVERY_RETRY_KEY = '__discovery__';
const CHANNEL_RETRY_KEY = '__channels__';

/** Explicitly marked per-message failures may be skipped; Cloud/DB/auth errors must remain retryable. */
export class PermanentConversationServersA2aMessageError extends Error {
  constructor(
    readonly reason: string,
    readonly localAgentId?: string,
    readonly localThreadId?: string,
    readonly threadRootId?: string,
  ) {
    super(reason);
    this.name = 'PermanentConversationServersA2aMessageError';
  }
}

/** Receives only locally addressed Cloud messages and advances only after durable enqueue or visible skip notice. */
export class ConversationServersA2aListener {
  private readonly channelRuns = new Map<string, ChannelRun>();
  private readonly retries = new Map<string, RetryState>();
  private readonly retryAttempts = new Map<string, number>();
  private readonly pendingChannelRetries = new Map<string, WatchedChannel>();
  private readonly retryScheduler: ConversationServersA2aScheduler;
  private readonly catchUpQueue: BoundedCatchUpQueue;
  private readonly bodyPolicy: A2aBodyPolicy;
  private readonly ownDevicePolicy: ConversationServersA2aOwnDevicePolicy;
  private readonly delivery: ConversationServersA2aDeliveryObserver;
  private readonly sequenceGaps: ConversationServersA2aSequenceGapTracker;
  private readonly watchPolicy: ConversationServersChannelWatchPolicy;
  private readonly rowClassifier: ConversationServersInboundRowClassifier;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private watchedChannelsCache?: Map<string, WatchedChannel>;
  private knownChannelIdsCache?: Set<string>;
  private watchedChannelsRefresh?: Promise<WatchedChannel[]>;
  private stopped = false;
  private lastCatchUpCount = 0;
  private lastCatchUpMessageCount = 0;

  constructor(private readonly dependencies: ConversationServersA2aListenerDependencies) {
    if (!dependencies.deviceId.trim()) throw new Error('A2A listener requires this device id');
    this.retryScheduler = dependencies.scheduler ?? new TimeoutConversationServersA2aScheduler();
    this.catchUpQueue = dependencies.catchUpQueue ?? new BoundedCatchUpQueue();
    this.bodyPolicy = dependencies.bodyPolicy ?? new DefaultA2aBodyPolicy();
    this.ownDevicePolicy = dependencies.ownDevicePolicy ?? new ConversationServersA2aEchoOnlyPolicy();
    this.delivery = dependencies.deliveryObserver ?? new SilentConversationServersA2aDeliveryObserver();
    this.watchPolicy = dependencies.watchPolicy ?? new ConversationServersA2aChannelWatchPolicy();
    this.rowClassifier = dependencies.rowClassifier ?? new ConversationServersInboundRowClassifier();
    this.retryBaseDelayMs = Math.max(1, dependencies.retryBaseDelayMs ?? 1_000);
    this.retryMaxDelayMs = Math.max(this.retryBaseDelayMs, dependencies.retryMaxDelayMs ?? 60_000);
    this.sequenceGaps = new ConversationServersA2aSequenceGapTracker(
      Math.max(0, dependencies.sequenceGapSkipAfterMs ?? 60_000),
      dependencies.now ?? Date.now,
    );
  }

  /** Re-enables this singleton listener after a later Cloud sign-in. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.watchedChannelsCache = undefined;
    this.knownChannelIdsCache = undefined;
  }

  async onConnected(): Promise<void> {
    if (this.stopped) return;
    this.lastCatchUpMessageCount = 0;
    const channels = await this.refreshWatchedChannelsWithRetry();
    this.lastCatchUpCount = channels.length;
    await this.catchUpChannels(channels);
  }

  getLastCatchUpCount(): number { return this.lastCatchUpCount }
  getLastCatchUpMessageCount(): number { return this.lastCatchUpMessageCount }

  /** Wiring calls this when org/server/channel membership changes. */
  async onServersChanged(): Promise<void> {
    if (this.stopped) return;
    this.lastCatchUpMessageCount = 0;
    const channels = await this.refreshWatchedChannelsWithRetry();
    this.lastCatchUpCount = channels.length;
    await this.catchUpChannels(channels);
  }

  async onChannelChanged(channelId: string): Promise<void> {
    if (this.stopped || !channelId) return;
    const knownChannel = this.watchedChannelsCache !== undefined && this.knownChannelIdsCache?.has(channelId) === true;
    const channels = knownChannel
      ? [...this.watchedChannelsCache!.values()]
      : await this.refreshWatchedChannelsWithRetry();
    const matching = channels.filter(channel => channel.channelId === channelId);
    await this.catchUpChannels(matching);
  }

  /** Cancels all pending retry timers and prevents future retry scheduling. */
  stop(): void {
    this.stopped = true;
    for (const retry of this.retries.values()) retry.task.cancel();
    this.retries.clear();
    this.retryAttempts.clear();
    this.pendingChannelRetries.clear();
  }

  private async refreshWatchedChannels(): Promise<WatchedChannel[]> {
    if (this.watchedChannelsRefresh) return this.watchedChannelsRefresh;
    const refresh = this.readWatchedChannels();
    this.watchedChannelsRefresh = refresh;
    try { return await refresh; } finally {
      if (this.watchedChannelsRefresh === refresh) this.watchedChannelsRefresh = undefined;
    }
  }

  private async refreshWatchedChannelsWithRetry(): Promise<WatchedChannel[]> {
    try {
      const channels = await this.refreshWatchedChannels();
      this.cancelRetry(DISCOVERY_RETRY_KEY);
      return channels;
    } catch (error) {
      this.scheduleRetry(DISCOVERY_RETRY_KEY, () => { void this.onConnected().catch(() => undefined); });
      throw error;
    }
  }

  private async readWatchedChannels(): Promise<WatchedChannel[]> {
    const source = this.dependencies.channelSource;
    const [servers, joinedServers] = await Promise.all([
      source.list(),
      source.listJoined ? source.listJoined() : Promise.resolve([]),
    ]);
    const accessibleServers = new Map<string, (typeof servers)[number]>();
    for (const server of [...servers, ...joinedServers]) accessibleServers.set(server.id, server);
    const watchedServers = [...accessibleServers.values()].filter(server => server.visibility !== 'public' || server.joined === true);
    const perServer = await Promise.all(watchedServers
      .map(async server => {
        try {
          return { server, channels: await source.channels(server.id) };
        } catch {
          // A stale/removed server must not block channels from other servers.
          return { server, channels: [] as Array<{ id: string; kind: string }> };
        }
      }));
    const unique = new Map<string, WatchedChannel>();
    const knownChannelIds = new Set<string>();
    for (const { server, channels } of perServer) {
      for (const channel of channels) {
        knownChannelIds.add(channel.id);
        if (!this.watchPolicy.watches(server, channel)) continue;
        const key = this.channelKey(server.id, channel.id);
        unique.set(key, { serverId: server.id, channelId: channel.id, orgId: server.orgId ?? null });
      }
    }
    this.watchedChannelsCache = unique;
    this.knownChannelIdsCache = knownChannelIds;
    return [...unique.values()];
  }

  /** Drops a gone channel from the watched view at once, so a later change event does not read it again. */
  private forgetChannel(serverId: string, channelId: string): void {
    const key = this.channelKey(serverId, channelId);
    this.watchedChannelsCache?.delete(key);
    this.knownChannelIdsCache?.delete(channelId);
    this.sequenceGaps.clear(key);
    this.pendingChannelRetries.delete(key);
    this.retryAttempts.delete(key);
    this.cancelChannelRetryIfIdle();
  }

  private async catchUpChannels(channels: ReadonlyArray<WatchedChannel>): Promise<void> {
    const results = await this.catchUpQueue.run(channels.map(channel => () => this.stopped
      ? Promise.resolve()
      : this.catchUpSerialized(channel.serverId, channel.channelId)));
    this.scheduleChannelRetry();
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async retryPendingChannels(): Promise<void> {
    if (this.stopped) return;
    const channels = [...this.pendingChannelRetries.values()];
    this.pendingChannelRetries.clear();
    await this.catchUpChannels(channels);
  }

  private catchUpSerialized(serverId: string, channelId: string): Promise<void> {
    const key = this.channelKey(serverId, channelId);
    const existing = this.channelRuns.get(key);
    if (existing) {
      existing.dirty = true;
      return existing.promise;
    }
    const run: ChannelRun = { dirty: false, promise: Promise.resolve() };
    run.promise = Promise.resolve().then(async() => {
      do {
        run.dirty = false;
        await this.catchUpChannel(serverId, channelId);
      } while (run.dirty && !this.stopped);
    }).then(() => {
      this.pendingChannelRetries.delete(key);
      this.retryAttempts.delete(key);
      this.cancelChannelRetryIfIdle();
    }).catch(error => {
      if (!this.stopped) {
        if (!this.pendingChannelRetries.has(key)) {
          this.retryAttempts.set(key, (this.retryAttempts.get(key) ?? 0) + 1);
        }
        this.pendingChannelRetries.set(key, { serverId, channelId, orgId: null });
      }
      throw error;
    }).finally(() => {
      if (this.channelRuns.get(key) === run) this.channelRuns.delete(key);
    });
    this.channelRuns.set(key, run);
    return run.promise;
  }

  private async catchUpChannel(serverId: string, channelId: string): Promise<void> {
    let cursor = await this.dependencies.cursors.load(serverId, channelId);
    if (cursor === null) {
      const latest = await this.dependencies.messageSource.listAfter(serverId, channelId, 0, { includeReplies: true, limit: 100 });
      if (latest.gone) return this.forgetChannel(serverId, channelId);
      this.assertLatestSeq(latest.latestSeq);
      await this.dependencies.cursors.initialize(serverId, channelId, latest.latestSeq);
      if (latest.latestSeq > 0) this.delivery.skipped({ serverId, channelId, messageId: null, seq: latest.latestSeq, reason: 'history before this device first listed it (cursor started at the latest sequence)' });
      return;
    }

    const gapKey = this.channelKey(serverId, channelId);
    while (!this.stopped) {
      const page = await this.dependencies.messageSource.listAfter(
        serverId,
        channelId,
        cursor,
        { includeReplies: true, limit: 100 },
      );
      if (page.gone) return this.forgetChannel(serverId, channelId);
      this.assertLatestSeq(page.latestSeq);
      if (!Array.isArray(page.messages)) throw new Error('Invalid A2A Cloud message page');
      if (!page.messages.length) {
        if (page.hasMore) throw new Error('A2A Cloud page made no progress while reporting more messages');
        if (page.latestSeq <= cursor) {
          this.sequenceGaps.clear(gapKey);
          return;
        }
        // No readable row although Cloud's sequence is ahead: wait until the gap has outlived any write lag,
        // then move past it so it is not re-read forever. A row that becomes readable is delivered normally.
        const skipTo = this.sequenceGaps.observe(gapKey, cursor, page.latestSeq);
        if (skipTo === null || skipTo <= cursor) return;
        cursor = await this.dependencies.cursors.advance(serverId, channelId, skipTo);
        this.delivery.skipped({ serverId, channelId, messageId: null, seq: skipTo, reason: 'Cloud sequence ahead of readable rows (no row to deliver)' });
        return;
      }
      this.sequenceGaps.clear(gapKey);

      const beforePageSeq = cursor;
      const messages = [...page.messages].sort((left, right) => Number(left?.seq) - Number(right?.seq));
      for (const message of messages) {
        if (!Number.isSafeInteger(message?.seq) || message.seq < 0) throw new Error('Invalid A2A Cloud message sequence');
        if (message.seq <= cursor) continue;
        const cloudMessageId = this.validCloudMessageId(message.id);
        if (cloudMessageId && await this.dependencies.dedupe.has(serverId, channelId, cloudMessageId)) {
          this.delivery.skipped({ serverId, channelId, messageId: cloudMessageId, seq: message.seq, reason: 'already handled on this device (dedupe ledger)' });
          cursor = await this.dependencies.cursors.advance(serverId, channelId, message.seq);
          continue;
        }

        try {
          if (!cloudMessageId) throw new PermanentConversationServersA2aMessageError('Cloud message id was missing or oversized.');
          const skipReason = await this.processMessage(serverId, channelId, message, cloudMessageId);
          if (skipReason) this.delivery.skipped({ serverId, channelId, messageId: cloudMessageId, seq: message.seq, reason: skipReason });
          else this.lastCatchUpMessageCount++;
        } catch (error) {
          if (!this.isPermanentMessageError(error)) throw error;
          this.delivery.skipped({ serverId, channelId, messageId: cloudMessageId ?? null, seq: message.seq, reason: error instanceof Error ? error.message : 'permanent message error' });
          await this.recordPermanentSkip(serverId, channelId, message, cloudMessageId, error);
        }

        if (cloudMessageId) await this.dependencies.dedupe.remember(serverId, channelId, cloudMessageId);
        cursor = await this.dependencies.cursors.advance(serverId, channelId, message.seq);
      }

      if (!page.hasMore) return;
      if (cursor <= beforePageSeq) throw new Error('A2A Cloud page made no sequence progress while reporting more messages');
    }
  }

  /** Returns why the row was not dispatched, or null when it was handed to the inbox. */
  private async processMessage(
    serverId: string,
    channelId: string,
    message: ConversationServersA2aMessage,
    cloudMessageId: string,
  ): Promise<string | null> {
    const rowKind = this.rowClassifier.classify(message);
    if (rowKind === 'other') return `not an agent message (kind ${ String(message.kind).slice(0, 32) })`;
    const humanRows = this.dependencies.humanRows;
    if (message.threadRootId && (rowKind === 'human' || rowKind === 'a2a')) {
      await this.ensureThreadRootObserved(serverId, channelId, message.threadRootId);
    }
    if (message.threadRootId && humanRows?.isNonDispatchingThreadRoot &&
      await humanRows.isNonDispatchingThreadRoot(serverId, channelId, message.threadRootId)) {
      return 'thread rooted by a non-dispatching author is display-only';
    }
    if (rowKind === 'agent_text') {
      await humanRows?.observeAgentRoot(serverId, channelId, message);
      return 'agent-authored text is display-only';
    }
    const threadRootId = this.threadRootId(message, cloudMessageId);
    if (rowKind === 'human') {
      if (!humanRows) return 'human-authored text (no human-message path on this listener)';
      return humanRows.handle({ serverId, channelId, orgId: this.orgIdFor(serverId, channelId), message, cloudMessageId, threadRootId });
    }
    if (rowKind === 'a2a') {
      await humanRows?.observeAgentRoot(serverId, channelId, message);
      // Agent rows inside a thread a person started are display-only: no agent<->agent loop on human threads.
      if (humanRows && message.threadRootId && await humanRows.isHumanRootedThread(serverId, channelId, message.threadRootId)) {
        return 'agent row in a human-rooted thread is display-only';
      }
      // The sender's echo is only bookkeeping; a local recipient executes it once when the policy allows.
      const ownDevice = message.originDeviceId === this.dependencies.deviceId;
      if (ownDevice) await this.rememberOwnEcho(serverId, channelId, threadRootId, message);
      if (ownDevice && !await this.ownDevicePolicy.deliversOwnDeviceMessage(message)) return 'sent from this device to a registration that is not a local recipient (own echo)';
      return this.processAddressedMessage(serverId, channelId, threadRootId, cloudMessageId, message);
    }
    if (!this.isHopLimitStop(message)) return 'system row with no local action';
    await this.processStopNotice(serverId, channelId, threadRootId, cloudMessageId, message);
    return null;
  }

  /** First-watch baselines intentionally skip history; recover only the referenced root before routing a reply. */
  private async ensureThreadRootObserved(serverId: string, channelId: string, threadRootId: string): Promise<void> {
    const humanRows = this.dependencies.humanRows;
    if (!humanRows?.hasKnownThreadRoot || !humanRows.observeThreadRoot) return;
    if (await humanRows.hasKnownThreadRoot(serverId, channelId, threadRootId)) return;
    const fetchRoot = this.dependencies.messageSource.getThreadRoot;
    if (!fetchRoot) throw new Error('A2A message source cannot resolve an unknown thread root');
    const root = await fetchRoot.call(this.dependencies.messageSource, serverId, channelId, threadRootId);
    if (!root) throw new PermanentConversationServersA2aMessageError('Cloud did not return the referenced conversation thread root.', undefined, undefined, threadRootId);
    await humanRows.observeThreadRoot(serverId, channelId, threadRootId, root);
  }

  private orgIdFor(serverId: string, channelId: string): string | null {
    return this.watchedChannelsCache?.get(this.channelKey(serverId, channelId))?.orgId ?? null;
  }

  private async rememberOwnEcho(
    serverId: string,
    channelId: string,
    threadRootId: string,
    message: ConversationServersA2aMessage,
  ): Promise<void> {
    const sender = this.sender(message);
    if (this.requiredCloudText(message.authorAgentId, 'sender agent id', reason => {
      throw new PermanentConversationServersA2aMessageError(reason);
    }) !== sender.registrationId) {
      throw new PermanentConversationServersA2aMessageError('Cloud sender registration metadata did not match.');
    }
    if (message.originDeviceId !== sender.deviceId) throw new PermanentConversationServersA2aMessageError('Cloud sender device metadata did not match.');
    const result = await this.lookupRegistration(sender.registrationId);
    if (result.status === 'not_mine') return;
    if (!result.localAgentId) throw new PermanentConversationServersA2aMessageError('This device could not map the sender registration to a local agent.');
    const localThreadId = await this.dependencies.threads.getOrCreateLocalThreadId(serverId, channelId, threadRootId, result.localAgentId);
    await this.dependencies.threads.rememberLocalThreadParticipant(serverId, channelId, {
      threadRootId,
      registrationId: sender.registrationId,
      localAgentId: result.localAgentId,
      localThreadId,
    });
  }

  private async processAddressedMessage(
    serverId: string,
    channelId: string,
    threadRootId: string,
    cloudMessageId: string,
    message: ConversationServersA2aMessage,
  ): Promise<string | null> {
    const recipientRegistrationId = this.requiredCloudText(message.recipientAgentId, 'recipient registration id');
    const lookup = await this.lookupRegistration(recipientRegistrationId);
    if (lookup.status === 'not_mine') return `recipient registration ${ recipientRegistrationId } is not on this device`;
    if (!lookup.localAgentId) {
      throw new PermanentConversationServersA2aMessageError('The local recipient registration has no agent mapping.', 'sulla-desktop', undefined, threadRootId);
    }
    const localAgentId = lookup.localAgentId;
    this.assertLocalAgentId(localAgentId, undefined, threadRootId);
    const localThreadId = await this.dependencies.threads.getOrCreateLocalThreadId(serverId, channelId, threadRootId, localAgentId);

    const normalizedBody = this.body(message, localAgentId, localThreadId, threadRootId);
    const sender = this.sender(message, localAgentId, localThreadId, threadRootId);
    if (this.requiredCloudText(message.authorAgentId, 'sender agent id', reason => {
      throw new PermanentConversationServersA2aMessageError(reason, localAgentId, localThreadId, threadRootId);
    }) !== sender.registrationId) {
      throw new PermanentConversationServersA2aMessageError('Cloud sender registration metadata did not match.', localAgentId, localThreadId, threadRootId);
    }
    if (message.originDeviceId !== sender.deviceId) {
      throw new PermanentConversationServersA2aMessageError('Cloud sender device metadata did not match.', localAgentId, localThreadId, threadRootId);
    }

    await this.dependencies.threads.rememberLocalThreadParticipant(serverId, channelId, {
      threadRootId,
      registrationId: recipientRegistrationId,
      localAgentId,
      localThreadId,
    });
    const envelope: A2aInboundEnvelope = {
      cloudMessageId,
      serverId,
      channelId,
      threadRootId,
      localThreadId,
      seq: message.seq,
      body: normalizedBody,
      hopCount: this.hopCount(message, localAgentId, localThreadId, threadRootId),
      sender,
      recipientRegistrationId,
      recipientLocalAgentId: localAgentId,
      receivedAt: this.receivedAt(message, localAgentId, localThreadId, threadRootId),
      ...(message.scope ? { scope: message.scope } : {}),
    };
    try {
      const result = await this.dependencies.inboundSink.receiveRemoteA2a(envelope);
      this.assertEnqueued(result);
      this.delivery.dispatched({ serverId, channelId, messageId: cloudMessageId, seq: message.seq, recipientRegistrationId, localAgentId, result: String(result) });
      return null;
    } catch (error) {
      if (error instanceof Error && ['AmbiguousAgentInboxTargetError', 'NoAgentInboxTargetError'].includes(error.name)) {
        throw new PermanentConversationServersA2aMessageError('The local agent inbox target could not be resolved.', localAgentId, localThreadId, threadRootId);
      }
      throw error;
    }
  }

  private async processStopNotice(
    serverId: string,
    channelId: string,
    threadRootId: string,
    cloudMessageId: string,
    message: ConversationServersA2aMessage,
  ): Promise<void> {
    const maxHops = this.maxHops(message);
    if (!maxHops) throw new PermanentConversationServersA2aMessageError('Cloud hop-stop metadata was missing or invalid.', undefined, undefined, threadRootId);
    const participants = await this.dependencies.threads.localThreadParticipants(serverId, channelId, threadRootId);
    for (const candidate of participants) {
      const result = await this.lookupRegistration(candidate.registrationId);
      if (result.status === 'not_mine') continue;
      if (!result.localAgentId) throw new PermanentConversationServersA2aMessageError('A participating registration has no local agent mapping.', 'sulla-desktop', undefined, threadRootId);
      const localThreadId = await this.dependencies.threads.getOrCreateLocalThreadId(serverId, channelId, threadRootId, result.localAgentId);
      await this.dependencies.threads.rememberLocalThreadParticipant(serverId, channelId, {
        threadRootId,
        registrationId: candidate.registrationId,
        localAgentId: result.localAgentId,
        localThreadId,
      });
      const notice: RemoteA2aStopEnvelope = {
        serverId,
        channelId,
        threadRootId,
        localThreadId,
        maxHops,
        cloudMessageId,
        localAgentId: result.localAgentId,
      };
      this.assertEnqueued(await this.dependencies.inboundSink.receiveRemoteA2a(notice));
    }
  }

  private async recordPermanentSkip(
    serverId: string,
    channelId: string,
    message: ConversationServersA2aMessage,
    cloudMessageId: string | undefined,
    error: unknown,
  ): Promise<void> {
    const permanent = error instanceof PermanentConversationServersA2aMessageError ? error : undefined;
    const seq = message.seq;
    const skipId = cloudMessageId ?? `invalid-seq:${ encodeURIComponent(serverId) }:${ encodeURIComponent(channelId) }:${ seq }`;
    const threadRootId = permanent?.threadRootId ?? this.safeThreadRoot(message, skipId, seq);
    const reason = permanent?.reason ?? 'The local agent inbox target could not be resolved.';
    const record: ConversationServerA2aSkipRecord = {
      messageId: skipId,
      seq,
      reason,
      recordedAt: new Date().toISOString(),
    };
    await this.dependencies.skips.record(serverId, channelId, record);
    for (const target of await this.skipNoticeTargets(serverId, channelId, message, threadRootId, permanent)) {
      const localThreadId = target.localThreadId ?? await this.dependencies.threads.getOrCreateLocalThreadId(
        serverId, channelId, threadRootId, target.localAgentId,
      );
      const notice: RemoteA2aSkipNotice = {
        cloudMessageId: skipId,
        serverId,
        channelId,
        threadRootId,
        localThreadId,
        localAgentId: target.localAgentId,
        seq,
        reason,
      };
      await this.dependencies.skipNoticeSink.surfaceRemoteA2aSkipNotice(notice);
    }
  }

  private async skipNoticeTargets(
    serverId: string,
    channelId: string,
    message: ConversationServersA2aMessage,
    threadRootId: string,
    permanent?: PermanentConversationServersA2aMessageError,
  ): Promise<Array<{ localAgentId: string; localThreadId?: string }>> {
    if (this.validLocalAgentId(permanent?.localAgentId)) {
      return [{ localAgentId: permanent!.localAgentId!, localThreadId: permanent!.localThreadId }];
    }

    const targets = new Map<string, { localAgentId: string; localThreadId?: string }>();
    if (message.kind === 'system') {
      for (const participant of await this.dependencies.threads.localThreadParticipants(serverId, channelId, threadRootId)) {
        const registration = await this.lookupRegistration(participant.registrationId);
        if (registration.status === 'mine' && this.validLocalAgentId(registration.localAgentId)) {
          targets.set(registration.localAgentId!, {
            localAgentId: registration.localAgentId!,
            localThreadId: participant.localAgentId === registration.localAgentId ? participant.localThreadId : undefined,
          });
        }
      }
    } else if (message.kind === 'a2a' && this.validCloudMessageId(message.recipientAgentId)) {
      const registration = await this.lookupRegistration(message.recipientAgentId!);
      if (registration.status === 'mine' && this.validLocalAgentId(registration.localAgentId)) {
        targets.set(registration.localAgentId!, { localAgentId: registration.localAgentId! });
      }
    }
    return [...targets.values()];
  }

  private async lookupRegistration(registrationId: string): Promise<Exclude<ConversationServersA2aRegistrationResult, { status: 'not_ready' }>> {
    const result = await this.dependencies.localRegistrations.lookup(registrationId);
    if (result.status === 'not_ready') throw new ConversationServersA2aRegistrarNotReadyError();
    return result;
  }

  private sender(
    message: ConversationServersA2aMessage,
    localAgentId?: string,
    localThreadId?: string,
    threadRootId?: string,
  ): A2aSender {
    const card = message.agentCard;
    const permanent = (reason: string): never => {
      throw new PermanentConversationServersA2aMessageError(reason, localAgentId, localThreadId, threadRootId);
    };
    if (!card || typeof card !== 'object') return permanent('Cloud sender metadata was missing.');
    const registrationId = this.requiredCloudText(card.registrationId, 'sender registration id', permanent);
    const deviceId = this.requiredCloudText(card.deviceId, 'sender device id', permanent);
    const displayName = this.nullableDisplayName(card.displayName, 'Unknown agent', permanent);
    const ownerDisplayName = this.nullableDisplayName(card.ownerDisplayName, 'Unknown person', permanent);
    const deviceLabel = card.deviceLabel === null || card.deviceLabel === undefined
      ? null
      : this.requiredCloudText(card.deviceLabel, 'sender device label', permanent);
    return { registrationId, displayName, ownerDisplayName, deviceId, deviceLabel };
  }

  private body(
    message: ConversationServersA2aMessage,
    localAgentId?: string,
    localThreadId?: string,
    threadRootId?: string,
  ): string {
    if (typeof message.body !== 'string') {
      throw new PermanentConversationServersA2aMessageError('Remote message body was null or malformed.', localAgentId, localThreadId, threadRootId);
    }
    const validation = this.bodyPolicy.validate(message.body);
    if (!validation.ok) {
      throw new PermanentConversationServersA2aMessageError('Remote message body was empty or exceeded the 4,000-character limit.', localAgentId, localThreadId, threadRootId);
    }
    return validation.body;
  }

  private nullableDisplayName(value: unknown, fallback: string, permanent: (reason: string) => never): string {
    if (value === null || value === undefined) return fallback;
    if (typeof value !== 'string' || value.length > 256) return permanent('Cloud sender display name was oversized or malformed.');
    return value.trim() ? value : fallback;
  }

  private requiredCloudText(value: unknown, label: string, permanent?: (reason: string) => never): string {
    const fail = permanent ?? ((reason: string): never => { throw new PermanentConversationServersA2aMessageError(reason); });
    if (typeof value !== 'string' || !value.trim() || value.length > 256) return fail(`Cloud ${ label } was null, empty, or oversized.`);
    return value;
  }

  private threadRootId(message: ConversationServersA2aMessage, cloudMessageId: string): string {
    const value = message.threadRootId || cloudMessageId;
    if (typeof value !== 'string' || !value.trim() || value.length > 256) {
      throw new PermanentConversationServersA2aMessageError('Cloud thread root metadata was null or oversized.');
    }
    return value;
  }

  private safeThreadRoot(message: ConversationServersA2aMessage, cloudMessageId: string, seq: number): string {
    try { return this.threadRootId(message, cloudMessageId); } catch { return `invalid-thread-root-${ seq }`; }
  }

  private hopCount(message: ConversationServersA2aMessage, localAgentId: string, localThreadId: string, threadRootId: string): number {
    const value = message.a2aHopCount;
    if (!Number.isSafeInteger(value) || Number(value) < 1) {
      throw new PermanentConversationServersA2aMessageError('Cloud A2A hop count was missing or invalid.', localAgentId, localThreadId, threadRootId);
    }
    return Number(value);
  }

  private receivedAt(message: ConversationServersA2aMessage, localAgentId: string, localThreadId: string, threadRootId: string): string {
    if (typeof message.createdAt !== 'string' || !message.createdAt.trim() || message.createdAt.length > 64) {
      throw new PermanentConversationServersA2aMessageError('Cloud A2A creation timestamp was null or invalid.', localAgentId, localThreadId, threadRootId);
    }
    return message.createdAt;
  }

  private isHopLimitStop(message: ConversationServersA2aMessage): boolean {
    return message.kind === 'system' && message.systemKind === 'a2a_hop_limit';
  }

  private maxHops(message: ConversationServersA2aMessage): number | undefined {
    const value = message.maxHops;
    return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : undefined;
  }

  private assertLocalAgentId(localAgentId: string, localThreadId: string | undefined, threadRootId: string): void {
    if (!this.validLocalAgentId(localAgentId)) {
      throw new PermanentConversationServersA2aMessageError('The local recipient id was invalid.', 'sulla-desktop', undefined, threadRootId);
    }
  }

  private validLocalAgentId(value?: string | null): boolean {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
  }

  private validCloudMessageId(value: unknown): string | undefined {
    return typeof value === 'string' && !!value.trim() && value.length <= 256 ? value : undefined;
  }

  private scheduleRetry(key: string, retry: () => void): void {
    if (this.stopped || this.retries.has(key)) return;
    const attempts = (this.retryAttempts.get(key) ?? 0) + 1;
    this.retryAttempts.set(key, attempts);
    const delayMs = Math.min(this.retryBaseDelayMs * (2 ** Math.min(attempts - 1, 30)), this.retryMaxDelayMs);
    const task = this.retryScheduler.schedule(() => {
      this.retries.delete(key);
      retry();
    }, delayMs);
    this.retries.set(key, { task });
  }

  private scheduleChannelRetry(): void {
    if (this.stopped || this.pendingChannelRetries.size === 0 || this.retries.has(CHANNEL_RETRY_KEY)) return;
    const delayMs = Math.max(...[...this.pendingChannelRetries.keys()].map(key => {
      const attempts = this.retryAttempts.get(key) ?? 1;
      return Math.min(this.retryBaseDelayMs * (2 ** Math.min(attempts - 1, 30)), this.retryMaxDelayMs);
    }));
    const task = this.retryScheduler.schedule(() => {
      this.retries.delete(CHANNEL_RETRY_KEY);
      void this.retryPendingChannels().catch(() => undefined);
    }, delayMs);
    this.retries.set(CHANNEL_RETRY_KEY, { task });
  }

  private cancelChannelRetryIfIdle(): void {
    if (this.pendingChannelRetries.size > 0) return;
    this.retries.get(CHANNEL_RETRY_KEY)?.task.cancel();
    this.retries.delete(CHANNEL_RETRY_KEY);
  }

  private cancelRetry(key: string): void {
    this.retries.get(key)?.task.cancel();
    this.retries.delete(key);
    this.retryAttempts.delete(key);
  }

  private isPermanentMessageError(error: unknown): boolean {
    if (error instanceof PermanentConversationServersA2aMessageError) return true;
    return error instanceof Error && ['AmbiguousAgentInboxTargetError', 'NoAgentInboxTargetError'].includes(error.name);
  }

  private assertLatestSeq(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid latest A2A sequence');
  }

  private assertEnqueued(result: unknown): void {
    if (result !== true && result !== 'queued' && result !== 'delivered' && result !== 'duplicate') {
      throw new Error('Remote A2A message was not durably enqueued');
    }
  }

  private channelKey(serverId: string, channelId: string): string { return `${ serverId }\u0000${ channelId }`; }
}
