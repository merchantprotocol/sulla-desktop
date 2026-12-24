// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { AgentInboxRenderer } from './AgentInboxRenderer';
import { ReceiverRunGuard } from './ReceiverRunGuard';
import { LegacyRemoteA2aInboxTargetNormalizer } from './LegacyRemoteA2aInboxTargetNormalizer';
import { type A2aInboundEnvelope, type RemoteA2aSkipNotice, type RemoteA2aStopMetadata } from '../../shared/conversationServerA2a';
import { ConsumedInputRegistry } from './ConsumedInputRegistry';
import { InputAcknowledgementRetrier } from './InputAcknowledgementRetrier';
import type { PeerExchangeMetadata } from './PeerExchangeTracker';

export type AgentMessageKind = 'human' | 'decision' | 'parent' | 'child' | 'peer' | 'contract' | 'blocker' | 'org';
export type AgentInboxDeliveryReceipt = 'accepted' | 'deferred' | 'failed';
export type AgentInboxEntryDeliveryOutcome = 'accepted' | 'steered' | 'obsolete' | 'deferred' | 'failed';
export interface AgentInboxWakeContext {
  runGuardReserved: boolean;
  /**
   * Optional per-entry delivery settlement owned by AgentInbox.
   * Delivery implementations that dispatch claimed entries one by one report
   * each entry's outcome here instead of calling acknowledgeEntries() directly.
   */
  settleEntry?(entry: AgentInboxEntry, outcome: AgentInboxEntryDeliveryOutcome): Promise<boolean>;
}
export type RemoteA2aStopNoticeMetadata = RemoteA2aStopMetadata;
export interface RemoteA2aStopEnvelope extends RemoteA2aStopMetadata { localAgentId: string; localThreadId: string }
export interface AgentMessageEnvelope {
  from: string;
  kind: AgentMessageKind;
  body: string;
  senderChannel?: string;
  senderThreadId?: string;
  senderJobId?: string;
  senderLabel?: string;
  targetId?: string;
  replyToThreadId?: string;
  ids: {
    messageId: string;
    remoteMessageId?: string;
    orgId?: string;
    orgName?: string;
    jobId?: string;
    taskIndex?: number;
    threadId?: string;
    hostSeq?: number;
    relayed?: boolean;
    remoteA2a?: A2aInboundEnvelope;
    remoteA2aStop?: RemoteA2aStopNoticeMetadata;
    remoteA2aSkip?: RemoteA2aSkipNotice;
    parentLifecycleNotice?: boolean;
    /** Peer exchange hop metadata; `contextOnly` rows never wake their receiver on their own. */
    peerExchange?: Partial<PeerExchangeMetadata>;
    /** On a "Peer message was not delivered" notice: the original peer message id. */
    undeliveredPeerMessageId?: string;
    /** Stored for the receiver to read on its next real wake; never starts a turn by itself. */
    readOnlyContext?: boolean;
  };
}
export interface AgentInboxTarget { channel: string; threadId?: string; agentId?: string; jobId?: string; label?: string }
export interface AgentInboxEntry {
  envelope: AgentMessageEnvelope;
  target: AgentInboxTarget;
  queuedAtMs?: number;
  /** In-memory only: read-only context rows folded into this entry's rendered wake. */
  readOnlyContext?: AgentInboxEntry[];
}
export interface AgentInboxClaim { owner: string; target: AgentInboxTarget; entries: AgentInboxEntry[] }
export interface AgentInboxClaimOptions {
  /** Message IDs already deferred in this flush/wake pass so claim skips past them. */
  excludeMessageIds?: readonly string[];
  /** Restrict claim to parent lifecycle notices (`ids->>'parentLifecycleNotice' = 'true'`). */
  lifecycleOnly?: boolean;
  /** Restrict claim to rows whose kind is not in this list (e.g. ['human', 'decision']). */
  excludeKinds?: readonly AgentMessageKind[];
}
export interface AgentInboxRepository {
  /** Shared with the inbox service so consumed-but-unacked IDs are never woken again. */
  readonly consumedInputRegistry?: ConsumedInputRegistry;
  enqueue(entry: AgentInboxEntry): Promise<boolean>;
  claim(target: AgentInboxTarget, owner: string, options?: AgentInboxClaimOptions): Promise<AgentInboxClaim>;
  renew(claim: AgentInboxClaim): Promise<void>;
  acknowledge(claim: AgentInboxClaim): Promise<void>;
  acknowledgeIds(target: AgentInboxTarget, messageIds: string[]): Promise<void>;
  release(claim: AgentInboxClaim): Promise<void>;
  pendingTargets(): Promise<AgentInboxTarget[]>;
  /** Unread lifecycle rows only; used on system resume without replaying unrelated messages. */
  pendingLifecycleTargets?(): Promise<AgentInboxTarget[]>;
  /** Check whether any unleased, undelivered row matching options remains for this target. */
  hasPending?(target: AgentInboxTarget, options?: AgentInboxClaimOptions): Promise<boolean>;
  retargetClaimEntries?(claim: AgentInboxClaim, entries: AgentInboxEntry[]): Promise<void>;
}
export interface AgentInboxDeliveryPolicy {
  isRunning(target: AgentInboxTarget): boolean;
  wake(target: AgentInboxTarget, batch: string, entries: AgentInboxEntry[], context?: AgentInboxWakeContext): Promise<AgentInboxDeliveryReceipt>;
  /** Lifecycle notices remain durably unread while their exact parent is paused or terminal. */
  canWake?(target: AgentInboxTarget, entries: AgentInboxEntry[]): Promise<boolean> | boolean;
  /** Obsolete lifecycle notices (already resumed/completed/pruned child) are acknowledged silently without waking. */
  isObsolete?(target: AgentInboxTarget, entry: AgentInboxEntry): Promise<boolean> | boolean;
}
export interface AgentInboxScheduler { schedule(callback: () => void): void }
export interface AgentInboxReceiveOptions { returnAfterDurableEnqueue?: boolean }

class ImmediateAgentInboxScheduler implements AgentInboxScheduler {
  schedule(callback: () => void): void { setImmediate(callback); }
}

/**
 * Owns per-entry acknowledgement and live claim-subset tracking during a single
 * AgentInbox delivery pass so lease renewals only touch still-unacked entries,
 * each accepted or obsolete row is acknowledged once through AgentInbox's
 * retrier, and partial deferrals report accurate delivered counts.
 */
class AgentInboxClaimSession {
  private readonly owner: string;
  private readonly target: AgentInboxTarget;
  private readonly remainingById = new Map<string, AgentInboxEntry>();
  private readonly settledIds = new Set<string>();
  private acceptedCount = 0;
  private ackFailure = false;
  private perEntrySettlementUsed = false;
  private beforeAcknowledge?: () => Promise<void>;
  private hasLeaseLoss?: () => boolean;

  constructor(
    claim: AgentInboxClaim,
    private readonly acknowledgeEntries: (subsetClaim: AgentInboxClaim) => Promise<boolean>,
  ) {
    this.owner = claim.owner;
    this.target = claim.target;
    for (const entry of claim.entries) {
      const id = entry.envelope.ids?.messageId;
      if (id) this.remainingById.set(id, entry);
    }
  }

  setRenewalCoordinator(waitForRenewal: () => Promise<void>, hasLeaseLoss: () => boolean): void {
    this.beforeAcknowledge = waitForRenewal;
    this.hasLeaseLoss = hasLeaseLoss;
  }

  context(runGuardReserved: boolean): AgentInboxWakeContext {
    return {
      runGuardReserved,
      settleEntry: (entry, outcome) => this.settleEntry(entry, outcome),
    };
  }

  remainingClaim(): AgentInboxClaim {
    return {
      owner: this.owner,
      target: this.target,
      entries: AgentInboxClaimSession.withFoldedContext([...this.remainingById.values()]),
    };
  }

  /** Live entries plus the read-only context rows folded into them; both share one claim outcome. */
  static withFoldedContext(entries: readonly AgentInboxEntry[]): AgentInboxEntry[] {
    return entries.flatMap(entry => [entry, ...(entry.readOnlyContext ?? [])]);
  }

  get deliveredCount(): number { return this.acceptedCount; }
  get hasAcknowledgementFailure(): boolean { return this.ackFailure; }
  get hasPerEntrySettlement(): boolean { return this.perEntrySettlementUsed; }

  async settleEntry(entry: AgentInboxEntry, outcome: AgentInboxEntryDeliveryOutcome): Promise<boolean> {
    this.perEntrySettlementUsed = true;
    const id = entry.envelope.ids?.messageId;
    if (!id || this.settledIds.has(id)) return !this.ackFailure && !(this.hasLeaseLoss?.() ?? false);
    this.settledIds.add(id);
    if (outcome === 'accepted' || outcome === 'obsolete') {
      const claimedEntry = this.remainingById.get(id);
      if (!claimedEntry) return !this.ackFailure && !(this.hasLeaseLoss?.() ?? false);
      this.remainingById.delete(id);
      await this.beforeAcknowledge?.();
      const acknowledged = await this.acknowledgeEntries({
        owner: this.owner,
        target: this.target,
        entries: AgentInboxClaimSession.withFoldedContext([claimedEntry]),
      });
      if (outcome === 'accepted') this.acceptedCount++;
      if (!acknowledged) {
        this.ackFailure = true;
        return false;
      }
      return !(this.hasLeaseLoss?.() ?? false);
    }
    return !(this.hasLeaseLoss?.() ?? false);
  }

  async acknowledgeUnsettledEntries(entries: readonly AgentInboxEntry[]): Promise<boolean> {
    const unsettled: AgentInboxEntry[] = [];
    for (const entry of entries) {
      const id = entry.envelope.ids?.messageId;
      if (!id || this.settledIds.has(id)) continue;
      const claimedEntry = this.remainingById.get(id);
      if (!claimedEntry) continue;
      this.settledIds.add(id);
      this.remainingById.delete(id);
      unsettled.push(claimedEntry);
    }
    if (!unsettled.length) return !this.ackFailure;
    await this.beforeAcknowledge?.();
    const acknowledged = await this.acknowledgeEntries({
      owner: this.owner,
      target: this.target,
      entries: AgentInboxClaimSession.withFoldedContext(unsettled),
    });
    this.acceptedCount += unsettled.length;
    if (!acknowledged) this.ackFailure = true;
    return acknowledged;
  }
}

/** Durable, leased, deduplicated mailbox. It never interrupts an active receiver. */
export class AgentInbox {
  private readonly renderer = new AgentInboxRenderer();
  private readonly consumedInputs: ConsumedInputRegistry;
  private readonly acknowledgementRetrier: InputAcknowledgementRetrier;
  constructor(
    private readonly repository: AgentInboxRepository,
    private readonly delivery: AgentInboxDeliveryPolicy,
    private readonly runGuard = new ReceiverRunGuard(),
    private readonly maxDrainTurns = 8,
    private readonly leaseRenewIntervalMs = 30_000,
    private readonly scheduler: AgentInboxScheduler = new ImmediateAgentInboxScheduler(),
    private readonly legacyRemoteA2aTargetNormalizer = new LegacyRemoteA2aInboxTargetNormalizer(),
    consumedInputRegistry?: ConsumedInputRegistry,
    acknowledgementRetrier?: InputAcknowledgementRetrier,
  ) {
    this.consumedInputs = consumedInputRegistry ?? repository.consumedInputRegistry ?? new ConsumedInputRegistry();
    this.acknowledgementRetrier = acknowledgementRetrier ?? new InputAcknowledgementRetrier();
  }

  async receive(entry: AgentInboxEntry, options: AgentInboxReceiveOptions = {}): Promise<'duplicate' | 'queued' | 'delivered'> {
    const queuedEntry = entry.queuedAtMs === undefined ? { ...entry, queuedAtMs: Date.now() } : entry;
    const inserted = await this.queue(queuedEntry);
    if (!inserted) return 'duplicate';
    if (options.returnAfterDurableEnqueue) {
      this.scheduler.schedule(() => { void this.deliverEnqueued(queuedEntry); });
      return 'queued';
    }
    try { return await this.dispatchQueued(queuedEntry) }
    catch (error) {
      if (this.delivery.isRunning(queuedEntry.target)) return 'queued';
      throw error;
    }
  }

  /** Persist without waking; callers can safely defer paused or terminal parents. */
  async queue(entry: AgentInboxEntry): Promise<boolean> {
    const queuedEntry = entry.queuedAtMs === undefined ? { ...entry, queuedAtMs: Date.now() } : entry;
    return this.repository.enqueue(queuedEntry);
  }

  /** Wake one already-persisted entry, including an idempotent retry after enqueue-before-wake interruption. */
  async dispatchQueued(entry: AgentInboxEntry): Promise<'queued' | 'delivered'> {
    return this.dispatchQueuedBatch([entry]);
  }

  /** Batch sibling lifecycle notices into a single parent input turn. */
  async dispatchQueuedBatch(entries: AgentInboxEntry[]): Promise<'queued' | 'delivered'> {
    if (!entries.length) return 'queued';
    const target = entries[0].target;
    if (entries.some(entry => !this.isSameTarget(entry.target, target))) throw new Error('A queued inbox batch must target one receiver.');
    entries = await this.excludeConsumedEntries(target, entries);
    if (!entries.length) return 'delivered';
    entries = await this.acknowledgeObsoleteDirectEntries(target, entries);
    if (!entries.length) return 'delivered';
    // Read-only peer context stays unread and rides along with the next real wake.
    entries = entries.filter(entry => !this.isReadOnlyContext(entry));
    if (!entries.length) return 'queued';
    const hasParentLifecycleNotice = entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true);
    if (!await this.canWake(target, entries)) return 'queued';
    if (this.delivery.isRunning(target)) {
      const wakeEntries = entries.filter(entry => entry.envelope.kind !== 'human' && entry.envelope.kind !== 'decision' && target.threadId);
      if (!wakeEntries.length) return 'queued';
      // Recheck at the delivery boundary: the receiver can become explicitly
      // paused or stopped after the durable row was queued.
      if (!await this.canWake(target, wakeEntries)) return 'queued';
      const session = this.createDirectSession(target, wakeEntries);
      const receipt = await this.delivery.wake(target, this.render(wakeEntries), wakeEntries, session.context(false));
      if (receipt === 'accepted' && !session.hasAcknowledgementFailure) {
        await session.acknowledgeUnsettledEntries(wakeEntries);
      }
      if (session.hasAcknowledgementFailure) return session.deliveredCount > 0 ? 'delivered' : 'queued';
      if (receipt === 'failed' && hasParentLifecycleNotice) throw new Error('Agent inbox delivery failed for an active receiver.');
      if (session.deliveredCount > 0) return 'delivered';
      if (receipt === 'accepted' && wakeEntries.length === entries.length) return 'delivered';
      return 'queued';
    }
    return await this.flush(target, hasParentLifecycleNotice) > 0 ? 'delivered' : 'queued';
  }

  /** Steer pending system messages into an already-running receiver after a parked parent resumes. */
  async wakePending(target: AgentInboxTarget, options: { lifecycleOnly?: boolean } = {}): Promise<number> {
    if (!this.delivery.isRunning(target)) return this.flush(target, true, options);
    if (!target.threadId) return 0;
    const deferredMessageIds = new Set<string>();
    const baseClaimOptions = {
      ...(options.lifecycleOnly ? { lifecycleOnly: true } : {}),
      excludeKinds: ['human', 'decision'] as const,
    };
    while (true) {
      let claim = await this.claimWithOptions(target, this.buildClaimOptions(baseClaimOptions, deferredMessageIds));
      if (!claim.entries.length) return 0;

      const alreadyDeferred = claim.entries.filter(entry => deferredMessageIds.has(entry.envelope.ids.messageId));
      if (alreadyDeferred.length) {
        await this.repository.release({ ...claim, entries: alreadyDeferred });
        const remaining = claim.entries.filter(entry => !deferredMessageIds.has(entry.envelope.ids.messageId));
        if (!remaining.length) return 0;
        claim = { ...claim, entries: remaining };
      }

      const excludedConsumed = await this.excludeConsumedClaimEntries(claim);
      claim = excludedConsumed.claim;
      if (!claim.entries.length) {
        if (this.recordDeferredIds(deferredMessageIds, excludedConsumed.consumedIds)) continue;
        return 0;
      }

      let wakeEntries: AgentInboxEntry[] = [];
      const deferredEntries: AgentInboxEntry[] = [];
      let session: AgentInboxClaimSession | undefined;
      let receipt: AgentInboxDeliveryReceipt = 'failed';
      let renewalFailure: unknown;
      let renewal = Promise.resolve();
      let renewalTimer: ReturnType<typeof setInterval> | undefined;
      let handledAfterWake = false;
      let shouldContinue = false;
      try {
        const obsoleteResult = await this.acknowledgeObsoleteEntries(claim, deferredMessageIds);
        if (!obsoleteResult.liveEntries.length) {
          if (obsoleteResult.ackFailed) return 0;
          continue;
        }
        claim = { ...claim, entries: obsoleteResult.liveEntries };
        for (const entry of claim.entries) {
          if ((options.lifecycleOnly && entry.envelope.ids.parentLifecycleNotice !== true)
            || entry.envelope.kind === 'human' || entry.envelope.kind === 'decision'
            || !await this.canWake(entry.target, [entry])) deferredEntries.push(entry);
          else wakeEntries.push(entry);
        }
        let learnedNewDeferral = false;
        if (deferredEntries.length) {
          await this.repository.release({ ...claim, entries: deferredEntries });
          learnedNewDeferral = this.recordDeferredEntries(deferredMessageIds, deferredEntries) || learnedNewDeferral;
          claim = { ...claim, entries: wakeEntries };
        }
        if (wakeEntries.length) {
          const folded = await this.foldReadOnlyContext({ ...claim, entries: wakeEntries }, deferredMessageIds);
          learnedNewDeferral = folded.learnedNewDeferral || learnedNewDeferral;
          claim = folded.claim;
          wakeEntries = folded.claim.entries;
        }
        if (!wakeEntries.length || !await this.canWake(target, wakeEntries)) {
          if (wakeEntries.length) {
            await this.repository.release({ ...claim, entries: AgentInboxClaimSession.withFoldedContext(wakeEntries) });
            if (this.recordBoundaryDeferral(deferredMessageIds, wakeEntries, learnedNewDeferral)) continue;
            return 0;
          }
          if (learnedNewDeferral) continue;
          return 0;
        }
        const wakeClaim = { ...claim, entries: wakeEntries };
        session = this.createClaimSession(wakeClaim);
        const activeSession = session;
        const renew = () => {
          renewal = renewal.then(async() => {
            const remaining = activeSession.remainingClaim();
            if (!remaining.entries.length) return;
            await this.repository.renew(remaining);
          }).catch(error => { renewalFailure ??= error; });
        };
        activeSession.setRenewalCoordinator(() => renewal, () => renewalFailure !== undefined);
        renewalTimer = setInterval(renew, this.leaseRenewIntervalMs);
        renewalTimer.unref?.();
        receipt = await this.delivery.wake(target, this.render(wakeEntries), wakeEntries, activeSession.context(false));
        clearInterval(renewalTimer);
        renewalTimer = undefined;
        await renewal;
        if (renewalFailure) throw renewalFailure;
        if (receipt === 'accepted' && !activeSession.hasAcknowledgementFailure) {
          await activeSession.acknowledgeUnsettledEntries(wakeEntries);
        }
        const remaining = activeSession.remainingClaim();
        if (remaining.entries.length) await this.repository.release(remaining);
        handledAfterWake = true;
        if (!activeSession.hasAcknowledgementFailure && receipt === 'accepted'
          && activeSession.deliveredCount === 0 && !remaining.entries.length) {
          shouldContinue = true;
        }
      } catch (error) {
        if (renewalTimer) clearInterval(renewalTimer);
        await renewal.catch(() => undefined);
        if (!handledAfterWake) {
          const toRelease = session ? session.remainingClaim() : { ...claim, entries: AgentInboxClaimSession.withFoldedContext(claim.entries) };
          if (toRelease.entries.length) await this.repository.release(toRelease);
        }
        throw error;
      }
      if (shouldContinue) continue;
      if (session?.hasAcknowledgementFailure) return session.deliveredCount;
      if (receipt === 'failed') throw new Error('Agent inbox delivery failed while waking a resumed receiver.');
      return session?.deliveredCount ?? 0;
    }
  }

  /** Acknowledge only IDs whose active-run steer reached a provider boundary. */
  isConsumed(messageId: string): Promise<boolean> { return this.consumedInputs.isConsumed(messageId); }

  async acknowledgeEntries(target: AgentInboxTarget, messageIds: string[]): Promise<void> {
    const uniqueIds = [...new Set(messageIds.filter(Boolean))];
    if (!uniqueIds.length) return;
    this.consumedInputs.recordConsumed(uniqueIds);
    // This method is used from an active-run acknowledgement callback, whose
    // caller owns the bounded retry loop. Keep this to one idempotent source
    // write so nested retries cannot multiply the configured backoff.
    await this.consumedInputs.persistConsumed(uniqueIds);
    await this.repository.acknowledgeIds(target, uniqueIds);
    await this.consumedInputs.recordAcknowledged(uniqueIds).catch(() => undefined);
  }

  /** Claims across processes and rechecks after each accepted turn so late arrivals cannot strand. */
  async flush(target: AgentInboxTarget, throwOnFailedDelivery = false, options: { lifecycleOnly?: boolean } = {}): Promise<number> {
    if (this.delivery.isRunning(target)) return 0;
    // This synchronous reservation closes the gap before the first repository
    // await: replay, recovery and live arrivals cannot start competing turns.
    const reservation = this.runGuard.tryReserve(target);
    if (!reservation) return 0;
    let delivered = 0;
    let deliveredTurns = 0;
    let hitCap = false;
    const deferredMessageIds = new Set<string>();
    const deferredTargets: AgentInboxTarget[] = [];
    try {
      while (deliveredTurns < this.maxDrainTurns) {
        let claim = await this.claimWithOptions(target, this.buildClaimOptions(options, deferredMessageIds));
        if (!claim.entries.length) break;

        // Guard against repositories that ignore optional excludeMessageIds:
        // release already-deferred rows immediately so we never re-check or spin.
        const alreadyDeferred = claim.entries.filter(entry => deferredMessageIds.has(entry.envelope.ids.messageId));
        if (alreadyDeferred.length) {
          await this.repository.release({ ...claim, entries: alreadyDeferred });
          const remaining = claim.entries.filter(entry => !deferredMessageIds.has(entry.envelope.ids.messageId));
          if (!remaining.length) break;
          claim = { ...claim, entries: remaining };
        }

        const excludedConsumed = await this.excludeConsumedClaimEntries(claim);
        claim = excludedConsumed.claim;
        if (!claim.entries.length) {
          if (this.recordDeferredIds(deferredMessageIds, excludedConsumed.consumedIds)) continue;
          break;
        }

        let learnedNewDeferral = false;
        if (options.lifecycleOnly) {
          const lifecycleEntries = claim.entries.filter(entry => entry.envelope.ids.parentLifecycleNotice === true);
          const unrelatedEntries = claim.entries.filter(entry => entry.envelope.ids.parentLifecycleNotice !== true);
          if (unrelatedEntries.length) {
            await this.repository.release({ ...claim, entries: unrelatedEntries });
            learnedNewDeferral = this.recordDeferredEntries(deferredMessageIds, unrelatedEntries) || learnedNewDeferral;
          }
          if (!lifecycleEntries.length) {
            if (learnedNewDeferral) continue;
            break;
          }
          claim = { ...claim, entries: lifecycleEntries };
        }
        try {
          const obsoleteResult = await this.acknowledgeObsoleteEntries(claim, deferredMessageIds);
          if (!obsoleteResult.liveEntries.length) {
            if (obsoleteResult.ackFailed) break;
            continue;
          }
          claim = { ...claim, entries: obsoleteResult.liveEntries };
        } catch (error) {
          await this.repository.release(claim);
          throw error;
        }
        if (this.delivery.canWake) {
          const allowed: AgentInboxEntry[] = [];
          const deferred: AgentInboxEntry[] = [];
          const fullClaim = claim;
          try {
            for (const entry of claim.entries) {
              if (await this.canWake(entry.target, [entry])) allowed.push(entry);
              else deferred.push(entry);
            }
            if (deferred.length) {
              await this.repository.release({ ...claim, entries: deferred });
              learnedNewDeferral = this.recordDeferredEntries(deferredMessageIds, deferred) || learnedNewDeferral;
            }
            if (!allowed.length) {
              if (learnedNewDeferral) continue;
              break;
            }
            if (deferred.length) claim = { ...claim, entries: allowed };
          } catch (error) {
            await this.repository.release(fullClaim);
            throw error;
          }
        }
        const postCanWakeConsumed = await this.excludeConsumedClaimEntries(claim);
        claim = postCanWakeConsumed.claim;
        if (!claim.entries.length) {
          if (this.recordDeferredIds(deferredMessageIds, postCanWakeConsumed.consumedIds)) continue;
          break;
        }
        const folded = await this.foldReadOnlyContext(claim, deferredMessageIds);
        claim = folded.claim;
        if (!claim.entries.length) {
          if (folded.learnedNewDeferral) continue;
          break;
        }
        const preparedEntries = claim.entries.map(entry => {
          const normalizedTarget = this.legacyRemoteA2aTargetNormalizer.normalize(entry.target, entry);
          return normalizedTarget === entry.target ? entry : { ...entry, target: normalizedTarget };
        });
        const retargetedEntries = preparedEntries.filter((entry, index) => entry !== claim.entries[index]);
        const session = this.createClaimSession({ ...claim, entries: preparedEntries });
        let receipt: AgentInboxDeliveryReceipt = 'failed';
        let deferredAtBoundary = false;
        let boundaryShouldContinue = false;
        let renewalFailure: unknown;
        let renewal = Promise.resolve();
        const renew = () => {
          renewal = renewal.then(async() => {
            const remaining = session.remainingClaim();
            if (!remaining.entries.length) return;
            await this.repository.renew(remaining);
          }).catch(error => { renewalFailure ??= error; });
        };
        session.setRenewalCoordinator(() => renewal, () => renewalFailure !== undefined);
        const renewalTimer = setInterval(renew, this.leaseRenewIntervalMs);
        renewalTimer.unref?.();
        let shouldThrowFailedDelivery = false;
        try {
          if (retargetedEntries.length) {
            if (!this.repository.retargetClaimEntries) throw new Error('Inbox repository cannot persist a legacy remote A2A target');
            // Persist before dispatch: active-run acknowledgements use the current route as their target.
            await this.repository.retargetClaimEntries(claim, retargetedEntries);
            for (const group of this.groupByTarget(preparedEntries)) {
              const groupReceipt = await this.wakeRetargetedGroup(target, group, session);
              if (groupReceipt === 'busy') deferredTargets.push(group.target);
              receipt = groupReceipt === 'busy' ? 'deferred' : groupReceipt;
              if (receipt !== 'accepted') break;
              // Ack by this claim's lease, not receiver columns: NULL-thread rows
              // carry the claim's thread in memory and would never match.
              const acknowledged = await session.acknowledgeUnsettledEntries(group.entries);
              if (!acknowledged) {
                receipt = 'failed';
                break;
              }
            }
          } else {
            // Close the status-check-to-wake gap after the inbox claim and any
            // target normalization awaits have completed.
            if (!await this.canWake(target, preparedEntries)) {
              clearInterval(renewalTimer);
              await renewal;
              const remaining = session.remainingClaim();
              if (remaining.entries.length) await this.repository.release(remaining);
              boundaryShouldContinue = this.recordBoundaryDeferral(deferredMessageIds, preparedEntries, learnedNewDeferral);
              deferredAtBoundary = true;
            } else {
              receipt = await this.delivery.wake(target, this.render(preparedEntries), preparedEntries, session.context(true));
            }
          }
          clearInterval(renewalTimer);
          await renewal;
          if (renewalFailure) throw renewalFailure;
          if (deferredAtBoundary) {
            if (boundaryShouldContinue) continue;
            break;
          }
          if (receipt === 'accepted' && !session.hasAcknowledgementFailure) {
            await session.acknowledgeUnsettledEntries(preparedEntries);
          }
          const acceptedInClaim = session.deliveredCount;
          if (acceptedInClaim > 0) {
            delivered += acceptedInClaim;
            deliveredTurns++;
          }
          const remaining = session.remainingClaim();
          if (session.hasAcknowledgementFailure) {
            if (remaining.entries.length) await this.repository.release(remaining);
            break;
          }
          if (receipt === 'accepted') {
            if (remaining.entries.length) await this.repository.release(remaining);
            hitCap = acceptedInClaim > 0 && deliveredTurns === this.maxDrainTurns;
          } else {
            if (remaining.entries.length) await this.repository.release(remaining);
            if (receipt === 'failed' && throwOnFailedDelivery) shouldThrowFailedDelivery = true;
          }
        } catch (error) {
          clearInterval(renewalTimer);
          await renewal.catch(() => undefined);
          const remaining = session.remainingClaim();
          if (remaining.entries.length) await this.repository.release(remaining);
          throw error;
        }
        if (shouldThrowFailedDelivery) throw new Error('Agent inbox delivery failed while flushing a queued receiver.');
        if (receipt !== 'accepted') break;
      }
      return delivered;
    } finally {
      reservation.release();
      // A retargeted row deferred behind another receiver's guard is now
      // persisted and unleased there; retry it once that receiver is idle.
      for (const deferred of deferredTargets) this.scheduler.schedule(() => { void this.flush(deferred).catch(() => undefined); });
      if (hitCap) {
        try {
          const claimOptions = this.buildClaimOptions(options, deferredMessageIds);
          const hasMore = this.repository.hasPending
            ? await this.repository.hasPending(target, claimOptions)
            : (await this.repository.pendingTargets()).some(pending => this.isSameTarget(pending, target));
          if (hasMore) {
            this.scheduler.schedule(() => { void this.flush(target, false, options); });
          }
        } catch {
          // Preserve the original delivery or repository error.
        }
      }
    }
  }

  private isReadOnlyContext(entry: AgentInboxEntry): boolean {
    const ids = entry.envelope.ids;
    return ids.readOnlyContext === true || (entry.envelope.kind === 'peer' && ids.peerExchange?.contextOnly === true);
  }

  /**
   * Hop-limited peer rows never start a turn. When the claim holds only such
   * rows they are released unread (and skipped for the rest of this pass);
   * otherwise they are folded into the first real entry and rendered as
   * read-only context ahead of it. They are acknowledged together with that
   * entry after a successful delivery and released with it otherwise, so a
   * deferred or failed wake never loses them.
   */
  private async foldReadOnlyContext(
    claim: AgentInboxClaim,
    deferredMessageIds: Set<string>,
  ): Promise<{ claim: AgentInboxClaim; learnedNewDeferral: boolean }> {
    const context = claim.entries.filter(entry => this.isReadOnlyContext(entry));
    if (!context.length) return { claim, learnedNewDeferral: false };
    const live = claim.entries.filter(entry => !this.isReadOnlyContext(entry));
    if (!live.length) {
      await this.repository.release({ ...claim, entries: context });
      return { claim: { ...claim, entries: [] }, learnedNewDeferral: this.recordDeferredEntries(deferredMessageIds, context) };
    }
    // The context rows stay claimed alongside the live entry they ride with:
    // the claim session acknowledges them only when that entry is delivered,
    // and releases them unread with it when delivery defers or fails.
    const [first, ...rest] = live;
    return {
      claim: { ...claim, entries: [{ ...first, readOnlyContext: [...(first.readOnlyContext ?? []), ...context] }, ...rest] },
      learnedNewDeferral: false,
    };
  }

  private async excludeConsumedEntries(target: AgentInboxTarget, entries: AgentInboxEntry[]): Promise<AgentInboxEntry[]> {
    const inputIds = [...new Set(entries.map(entry => entry.envelope.ids.messageId))];
    const consumedIds = new Set(await this.consumedInputs.findConsumed(inputIds));
    if (!consumedIds.size) return entries;
    const ids = [...consumedIds];
    const acknowledged = await this.acknowledgementRetrier.acknowledge(ids, async() => {
      await this.consumedInputs.persistConsumed(ids);
      await this.repository.acknowledgeIds(target, ids);
    });
    if (acknowledged) await this.consumedInputs.recordAcknowledged(ids).catch(() => undefined);
    return entries.filter(entry => !consumedIds.has(entry.envelope.ids.messageId));
  }

  private claimWithOptions(target: AgentInboxTarget, claimOptions?: AgentInboxClaimOptions): Promise<AgentInboxClaim> {
    return claimOptions
      ? this.repository.claim(target, randomUUID(), claimOptions)
      : this.repository.claim(target, randomUUID());
  }

  private buildClaimOptions(
    options: { lifecycleOnly?: boolean; excludeKinds?: readonly AgentMessageKind[] },
    deferredMessageIds: ReadonlySet<string>,
  ): AgentInboxClaimOptions | undefined {
    const excludeMessageIds = deferredMessageIds.size ? [...deferredMessageIds] : undefined;
    const lifecycleOnly = options.lifecycleOnly === true ? true : undefined;
    const excludeKinds = options.excludeKinds?.length ? options.excludeKinds : undefined;
    if (!excludeMessageIds && !lifecycleOnly && !excludeKinds) return undefined;
    return {
      ...(excludeMessageIds ? { excludeMessageIds } : {}),
      ...(lifecycleOnly ? { lifecycleOnly } : {}),
      ...(excludeKinds ? { excludeKinds } : {}),
    };
  }

  private recordBoundaryDeferral(
    deferredMessageIds: Set<string>,
    entries: readonly AgentInboxEntry[],
    learnedNewDeferral: boolean,
  ): boolean {
    const lifecycleEntries = entries.filter(entry => entry.envelope.ids.parentLifecycleNotice === true);
    if (lifecycleEntries.length) return this.recordDeferredEntries(deferredMessageIds, lifecycleEntries) || learnedNewDeferral;
    if (entries.some(entry => entry.envelope.kind === 'org')) return false;
    return this.recordDeferredEntries(deferredMessageIds, entries) || learnedNewDeferral;
  }

  private recordDeferredEntries(deferredMessageIds: Set<string>, entries: readonly AgentInboxEntry[]): boolean {
    return this.recordDeferredIds(deferredMessageIds, entries.map(entry => entry.envelope.ids.messageId));
  }

  private recordDeferredIds(deferredMessageIds: Set<string>, messageIds: readonly string[]): boolean {
    let added = false;
    for (const id of messageIds) {
      if (id && !deferredMessageIds.has(id)) {
        deferredMessageIds.add(id);
        added = true;
      }
    }
    return added;
  }

  private async excludeConsumedClaimEntries(claim: AgentInboxClaim): Promise<{ claim: AgentInboxClaim; consumedIds: string[] }> {
    const inputIds = [...new Set(claim.entries.map(entry => entry.envelope.ids.messageId))];
    const consumedIds = new Set(await this.consumedInputs.findConsumed(inputIds));
    if (!consumedIds.size) return { claim, consumedIds: [] };
    const consumedEntries = claim.entries.filter(entry => consumedIds.has(entry.envelope.ids.messageId));
    const ids = [...consumedIds];
    const consumedClaim = { ...claim, entries: consumedEntries };
    const acknowledged = await this.acknowledgementRetrier.acknowledge(ids, async() => {
      await this.consumedInputs.persistConsumed(ids);
      await this.repository.acknowledge(consumedClaim);
    });
    if (acknowledged) await this.consumedInputs.recordAcknowledged(ids).catch(() => undefined);
    else await this.repository.release(consumedClaim).catch(() => undefined);
    return {
      claim: { ...claim, entries: claim.entries.filter(entry => !consumedIds.has(entry.envelope.ids.messageId)) },
      consumedIds: ids,
    };
  }

  private async acknowledgeClaim(claim: AgentInboxClaim): Promise<boolean> {
    const inputIds = [...new Set(claim.entries.map(entry => entry.envelope.ids.messageId).filter(Boolean))];
    if (!inputIds.length) return true;
    this.consumedInputs.recordConsumed(inputIds);
    const acknowledged = await this.acknowledgementRetrier.acknowledge(inputIds, async() => {
      await this.consumedInputs.persistConsumed(inputIds);
      await this.repository.acknowledge(claim);
    });
    if (acknowledged) await this.consumedInputs.recordAcknowledged(inputIds).catch(() => undefined);
    else await this.repository.release(claim).catch(() => undefined);
    return acknowledged;
  }

  private createClaimSession(claim: AgentInboxClaim): AgentInboxClaimSession {
    return new AgentInboxClaimSession(claim, subset => this.acknowledgeClaim(subset));
  }

  private createDirectSession(target: AgentInboxTarget, entries: AgentInboxEntry[]): AgentInboxClaimSession {
    return new AgentInboxClaimSession(
      { owner: '', target, entries },
      subset => this.acknowledgeIdsWithRetrier(target, subset.entries.map(entry => entry.envelope.ids.messageId)),
    );
  }

  private async acknowledgeIdsWithRetrier(target: AgentInboxTarget, messageIds: readonly string[]): Promise<boolean> {
    const ids = [...new Set(messageIds.filter(Boolean))];
    if (!ids.length) return true;
    this.consumedInputs.recordConsumed(ids);
    const acknowledged = await this.acknowledgementRetrier.acknowledge(ids, async() => {
      await this.consumedInputs.persistConsumed(ids);
      await this.repository.acknowledgeIds(target, ids);
    });
    if (acknowledged) await this.consumedInputs.recordAcknowledged(ids).catch(() => undefined);
    return acknowledged;
  }

  /**
   * A legacy row retargeted to another receiver must respect that receiver's
   * own run guard; the flush only holds the guard for its claim target.
   * 'busy' means another flush/run holds that receiver and nothing was woken.
   */
  private async wakeRetargetedGroup(
    flushTarget: AgentInboxTarget,
    group: { target: AgentInboxTarget; entries: AgentInboxEntry[] },
    session: AgentInboxClaimSession,
  ): Promise<AgentInboxDeliveryReceipt | 'busy'> {
    const render = () => this.render(group.entries);
    if (this.isSameTarget(group.target, flushTarget)) return this.delivery.wake(group.target, render(), group.entries, session.context(true));
    if (this.delivery.isRunning(group.target)) return 'busy';
    const groupReservation = this.runGuard.tryReserve(group.target);
    if (!groupReservation) return 'busy';
    try {
      return await this.delivery.wake(group.target, render(), group.entries, session.context(true));
    } finally {
      groupReservation.release();
    }
  }

  private isSameTarget(left: AgentInboxTarget, right: AgentInboxTarget): boolean {
    return left.channel === right.channel && left.threadId === right.threadId;
  }

  private groupByTarget(entries: AgentInboxEntry[]): Array<{ target: AgentInboxTarget; entries: AgentInboxEntry[] }> {
    const groups = new Map<string, { target: AgentInboxTarget; entries: AgentInboxEntry[] }>();
    for (const entry of entries) {
      const target = entry.target;
      const key = JSON.stringify([target.channel, target.threadId, target.agentId, target.jobId, target.label]);
      const group = groups.get(key) ?? { target, entries: [] };
      group.entries.push(entry);
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  private async acknowledgeObsoleteEntries(
    claim: AgentInboxClaim,
    deferredMessageIds: Set<string>,
  ): Promise<{ liveEntries: AgentInboxEntry[]; ackFailed: boolean }> {
    if (!this.delivery.isObsolete) return { liveEntries: claim.entries, ackFailed: false };
    const obsolete: AgentInboxEntry[] = [];
    const liveEntries: AgentInboxEntry[] = [];
    for (const entry of claim.entries) {
      if (await this.delivery.isObsolete(entry.target, entry)) obsolete.push(entry);
      else liveEntries.push(entry);
    }
    if (!obsolete.length) return { liveEntries, ackFailed: false };
    const acknowledged = await this.acknowledgeClaim({ ...claim, entries: obsolete });
    if (!acknowledged) this.recordDeferredEntries(deferredMessageIds, obsolete);
    return { liveEntries, ackFailed: !acknowledged };
  }

  private async acknowledgeObsoleteDirectEntries(target: AgentInboxTarget, entries: AgentInboxEntry[]): Promise<AgentInboxEntry[]> {
    if (!this.delivery.isObsolete) return entries;
    const obsoleteIds: string[] = [];
    const liveEntries: AgentInboxEntry[] = [];
    for (const entry of entries) {
      if (await this.delivery.isObsolete(entry.target, entry)) obsoleteIds.push(entry.envelope.ids.messageId);
      else liveEntries.push(entry);
    }
    if (obsoleteIds.length) await this.acknowledgeIdsWithRetrier(target, obsoleteIds);
    return liveEntries;
  }

  private async deliverEnqueued(entry: AgentInboxEntry): Promise<void> {
    try {
      await this.dispatchQueued(entry);
    } catch {
      // The durable inbox row remains available to normal retry/replay.
    }
  }

  private async canWake(target: AgentInboxTarget, entries: AgentInboxEntry[]): Promise<boolean> {
    return this.delivery.canWake ? this.delivery.canWake(target, entries) : true;
  }

  async replayPending(): Promise<number> {
    let delivered = 0;
    for (const target of await this.repository.pendingTargets()) if (!this.delivery.isRunning(target)) delivered += await this.flush(target);
    return delivered;
  }

  /** Resume only lifecycle-notice inbox rows, leaving unrelated mail unread. */
  async replayLifecyclePending(): Promise<number> {
    let delivered = 0;
    const targets = await (this.repository.pendingLifecycleTargets?.() ?? this.repository.pendingTargets());
    for (const target of targets) delivered += await this.wakePending(target, { lifecycleOnly: true });
    return delivered;
  }

  render(entries: AgentInboxEntry[]): string { return this.renderer.render(entries); }

}
