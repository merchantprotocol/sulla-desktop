// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LiveThreadStateMerge, type LiveThreadPageBoundary } from '@pkg/shared/LiveThreadStateMerge';
import { MessageEqualityComparator } from '@pkg/shared/MessageEqualityComparator';
import { MessageLogicalIdentity } from '@pkg/shared/MessageLogicalIdentity';
import { MessageTimestampPolicy } from '@pkg/shared/MessageTimestampPolicy';

import type { Message } from './Message';
import { RestoredThreadMerger } from './RestoredThreadMerger';
import type { ThreadState } from './Thread';
import type { MessageId } from '../types/chat';

export interface ReconcilePageInfo {
  hasMore: boolean;
  cursor:  string | null;
}

export interface ReconcileMessagesInput {
  canonical:           readonly Message[];
  live:                readonly Message[];
  removedBeforeMerge?: ReadonlySet<string>;
  page?:               ReconcilePageInfo;
  isRemote?:           boolean;
  existingDirtyIds?:   Iterable<string>;
}

export interface ReconcileMessagesResult {
  merged:                Message[];
  dirtyToUpsert:         Message[];
  idsToDiscardFromDirty: MessageId[];
  preferredLive:         Message[];
  pageBoundary?:         LiveThreadPageBoundary;
}

export interface ReconcileStateResult {
  state:                 ThreadState;
  dirtyToUpsert:         Message[];
  idsToDiscardFromDirty: MessageId[];
}

export interface ReconcileOutboxResult {
  dirtyToUpsert:        Message[];
  staleOutboxIds:       string[];
  unresolvedMessageIds: string[];
}

export interface ReconcilePrependOlderResult {
  prefixed:        Message[];
  filteredCurrent: Message[];
  replacedTailIds: MessageId[];
}

const INTERRUPTED_RESTART_ERROR = 'Interrupted after app restart.';

/**
 * Unified canonical transcript reconciliation for history merge, DB restore,
 * durable outbox replay, and older-page pagination.
 *
 * Ensures reopened or restored threads preserve original durable `createdAt`
 * timestamps, logical identity across legacy/canonical IDs, terminal tool/reply
 * outcomes, and chronological position without dirty-writing reopen timestamps
 * back to Postgres.
 */
export class CanonicalThreadReconciler {
  constructor(
    private readonly identity: MessageLogicalIdentity = new MessageLogicalIdentity(),
    private readonly timestamps: MessageTimestampPolicy = new MessageTimestampPolicy(),
    private readonly comparator: MessageEqualityComparator = new MessageEqualityComparator(),
  ) {}

  /**
   * True when a durable canonical row represents a completed terminal outcome
   * that must beat an in-flight or synthetically interrupted live copy.
   */
  preferDurableTerminalMessage(live: Message, durable: Message): boolean {
    if (live.kind === 'streaming' && durable.kind === 'sulla') return true;
    // Durable tool success settles both a live running card and a synthetic
    // restart-interruption error; a stored failure may be stale while a live run is active.
    if (live.kind === 'tool' && durable.kind === 'tool' && durable.status === 'ok') {
      return live.status === 'running'
        || (live.status === 'error' && live.error === INTERRUPTED_RESTART_ERROR);
    }
    // Resolved decision cards in Postgres must never be reopened by a stale pending copy.
    if (
      live.kind === 'tool_approval'
      && durable.kind === 'tool_approval'
      && (!live.decision || live.decision === 'pending')
      && Boolean(durable.decision)
      && durable.decision !== 'pending'
    ) {
      return true;
    }
    if (
      live.kind === 'tool_question'
      && durable.kind === 'tool_question'
      && (!live.status || live.status === 'pending')
      && Boolean(durable.status)
      && durable.status !== 'pending'
    ) {
      return true;
    }
    return false;
  }

  /** Reconcile canonical DB messages with live renderer messages and compute minimal dirty-set changes. */
  reconcileMessages(input: ReconcileMessagesInput): ReconcileMessagesResult {
    const { canonical, live, page, isRemote = false } = input;
    const removedBeforeMerge = input.removedBeforeMerge ?? new Set<string>();

    const canonicalById = new Map<string, Message>();
    for (const message of canonical) canonicalById.set(String(message.id), message);
    const canonicalByLogical = this.identity.latestByKey(canonical);

    const existingDirty = new Set<string>(input.existingDirtyIds ? [...input.existingDirtyIds].map(String) : []);
    const oldestCanonical = this.oldestCanonicalMessage(canonical);
    const pageBoundary: LiveThreadPageBoundary | undefined = page?.hasMore && oldestCanonical
      ? {
        hasMore: true,
        oldestCreatedAt: this.timestamps.isValidTimestamp(oldestCanonical.createdAt)
          ? oldestCanonical.createdAt
          : undefined,
        ...(existingDirty.size > 0 ? { protectedLiveIds: existingDirty } : {}),
      }
      : undefined;

    const firstCanonicalLiveIndex = live.findIndex(message =>
      Boolean(this.findDurable(message, canonicalById, canonicalByLogical)),
    );

    const liveRows: Message[] = [];
    const droppedPrePageIds = new Set<string>();
    for (let index = 0; index < live.length; index++) {
      const message = live[index];
      const hasDurable = Boolean(this.findDurable(message, canonicalById, canonicalByLogical));
      if (hasDurable) {
        liveRows.push(message);
        continue;
      }
      if (page?.hasMore && oldestCanonical) {
        if (this.isExcludedPrePage(message, index, firstCanonicalLiveIndex, oldestCanonical, isRemote, existingDirty)) {
          droppedPrePageIds.add(String(message.id));
          continue;
        }
      }
      liveRows.push(message);
    }

    const preferredLive: Message[] = [];
    const replacedLiveIds = new Set<string>();
    for (const message of liveRows) {
      const durable = this.findDurable(message, canonicalById, canonicalByLogical);
      if (!durable) {
        preferredLive.push(message);
        continue;
      }
      if (this.preferDurableTerminalMessage(message, durable)) {
        if (String(message.id) !== String(durable.id)) replacedLiveIds.add(String(message.id));
        preferredLive.push(durable);
        continue;
      }
      const reconciled = this.reconcilePair(durable, message);
      if (String(message.id) !== String(reconciled.id)) replacedLiveIds.add(String(message.id));
      preferredLive.push(reconciled);
    }

    const merger = new LiveThreadStateMerge(removedBeforeMerge, this.identity, this.timestamps);
    const merged = merger.list(canonical, preferredLive, removedBeforeMerge, pageBoundary);

    const mergedById = new Map<string, Message>();
    for (const message of merged) mergedById.set(String(message.id), message);

    const newestCanonical = canonical.at(-1);
    const newestCanonicalAt = newestCanonical && this.timestamps.isValidTimestamp(newestCanonical.createdAt)
      ? newestCanonical.createdAt
      : undefined;
    let newestCanonicalLiveIndex = -1;
    for (let index = 0; index < liveRows.length; index++) {
      if (this.findDurable(liveRows[index], canonicalById, canonicalByLogical)) {
        newestCanonicalLiveIndex = index;
      }
    }

    const idsToDiscard = new Set<string>([...droppedPrePageIds, ...replacedLiveIds]);
    const dirtyMap = new Map<string, Message>();

    // Iterate preferredLive (never raw liveRows) so reconciled timestamps and ids
    // govern change detection against durable Postgres rows.
    for (let index = 0; index < preferredLive.length; index++) {
      const rawLive = liveRows[index];
      const preferred = preferredLive[index];
      const resolved = mergedById.get(String(preferred.id)) ?? preferred;
      const durable = this.findDurable(preferred, canonicalById, canonicalByLogical)
        ?? this.findDurable(rawLive, canonicalById, canonicalByLogical);

      if (durable) {
        if (this.preferDurableTerminalMessage(rawLive, durable)) {
          idsToDiscard.add(String(rawLive.id));
          idsToDiscard.add(String(durable.id));
          continue;
        }
        if (this.comparator.sameMessage(resolved, durable)) {
          idsToDiscard.add(String(rawLive.id));
          idsToDiscard.add(String(resolved.id));
          continue;
        }
        if (String(rawLive.id) !== String(resolved.id)) idsToDiscard.add(String(rawLive.id));
        idsToDiscard.delete(String(resolved.id));
        dirtyMap.set(String(resolved.id), resolved);
        continue;
      }

      if (!mergedById.has(String(resolved.id))) {
        idsToDiscard.add(String(rawLive.id));
        idsToDiscard.add(String(resolved.id));
        continue;
      }

      const isNewerThanCanonical = newestCanonicalAt === undefined
        || (newestCanonicalLiveIndex >= 0
          ? index > newestCanonicalLiveIndex
          : (this.timestamps.isValidTimestamp(resolved.createdAt) && resolved.createdAt > newestCanonicalAt));
      const wasDirty = existingDirty.has(String(resolved.id)) || existingDirty.has(String(rawLive.id));
      if (isNewerThanCanonical || wasDirty) {
        idsToDiscard.delete(String(resolved.id));
        dirtyMap.set(String(resolved.id), resolved);
      }
    }

    for (const dirtyId of existingDirty) {
      if (dirtyMap.has(dirtyId)) continue;
      const resolved = mergedById.get(dirtyId);
      if (!resolved) {
        idsToDiscard.add(dirtyId);
        continue;
      }
      const durable = this.findDurable(resolved, canonicalById, canonicalByLogical);
      if (durable && this.comparator.sameMessage(resolved, durable)) {
        idsToDiscard.add(dirtyId);
      } else {
        idsToDiscard.delete(dirtyId);
        dirtyMap.set(dirtyId, resolved);
      }
    }

    return {
      merged,
      dirtyToUpsert: [...dirtyMap.values()],
      idsToDiscardFromDirty: [...idsToDiscard].map(id => id as MessageId),
      preferredLive,
      pageBoundary,
    };
  }

  /** Reconcile a full restored ThreadState with the live ThreadState (used by adoptRestoredState). */
  reconcileState(
    stored: ThreadState,
    live: ThreadState,
    options: {
      removedBeforeMerge?: ReadonlySet<string>;
      page?:               ReconcilePageInfo;
      isRemote?:           boolean;
      existingDirtyIds?:   Iterable<string>;
    } = {},
  ): ReconcileStateResult {
    const removedBeforeMerge = options.removedBeforeMerge ?? new Set<string>();
    const msgResult = this.reconcileMessages({
      canonical: stored.thread.messages,
      live: live.thread.messages,
      removedBeforeMerge,
      page: options.page,
      isRemote: options.isRemote ?? Boolean(stored.thread.remote ?? live.thread.remote),
      existingDirtyIds: options.existingDirtyIds,
    });

    const merger = new RestoredThreadMerger(removedBeforeMerge, this.identity, this.timestamps);
    const mergedState = merger.state(
      stored,
      { ...live, thread: { ...live.thread, messages: msgResult.preferredLive } },
      msgResult.pageBoundary,
    );

    return {
      state: {
        ...mergedState,
        thread: { ...mergedState.thread, messages: msgResult.merged },
      },
      dirtyToUpsert: msgResult.dirtyToUpsert,
      idsToDiscardFromDirty: msgResult.idsToDiscardFromDirty,
    };
  }

  /**
   * Deduplicate a single list (or reconcile a list against preferred overrides) using
   * logical identity, attempt/disposition precedence, and earliest valid `createdAt`.
   */
  deduplicateMessages(messages: readonly Message[], preferred: readonly Message[] = messages): Message[] {
    const sameInput = messages === preferred;
    const baseById = new Map<string, Message>();
    const baseByLogical = new Map<string, Message>();
    for (const message of messages) {
      this.accumulate(baseById, baseByLogical, message);
    }

    const prefById = sameInput ? baseById : new Map<string, Message>();
    const prefByLogical = sameInput ? baseByLogical : new Map<string, Message>();
    if (!sameInput) {
      for (const message of preferred) {
        this.accumulate(prefById, prefByLogical, message);
      }
    }

    const result: Message[] = [];
    const seenLogical = new Set<string>();
    const seenIds = new Set<string>();
    for (const message of messages) {
      const logical = this.identity.resolve(message);
      if (logical && seenLogical.has(logical.key)) continue;

      const base = logical
        ? (baseByLogical.get(logical.key) ?? message)
        : (baseById.get(String(message.id)) ?? message);
      const pref = logical
        ? prefByLogical.get(logical.key)
        : prefById.get(String(message.id));

      const selected = pref && pref !== base ? this.reconcilePair(base, pref) : base;
      if (logical) seenLogical.add(logical.key);
      const selectedId = String(selected.id);
      if (seenIds.has(selectedId)) continue;
      seenIds.add(selectedId);
      result.push(selected);
    }
    return result;
  }

  /** Reconcile durable outbox entries against the settled canonical transcript. */
  reconcileOutbox(
    outboxIds: readonly string[],
    outboxMessages: readonly Message[],
    currentMessages: readonly Message[],
  ): ReconcileOutboxResult {
    const savedById = new Map<string, Message>();
    for (const message of outboxMessages) savedById.set(String(message.id), message);

    const canonicalById = new Map<string, Message>();
    for (const message of currentMessages) canonicalById.set(String(message.id), message);
    const canonicalByLogical = this.identity.latestByKey(currentMessages);

    const dirtyToUpsert: Message[] = [];
    const dirtyIds = new Set<string>();
    const staleOutboxIds: string[] = [];
    const unresolvedMessageIds: string[] = [];

    for (const rawId of new Set(outboxIds.map(String))) {
      const candidate = savedById.get(rawId) ?? canonicalById.get(rawId);
      if (!candidate) {
        unresolvedMessageIds.push(rawId);
        continue;
      }

      const canonical = this.findDurable(candidate, canonicalById, canonicalByLogical);
      if (!canonical) {
        if (!dirtyIds.has(String(candidate.id))) {
          dirtyIds.add(String(candidate.id));
          dirtyToUpsert.push(candidate);
        }
        continue;
      }

      if (this.preferDurableTerminalMessage(candidate, canonical)) {
        staleOutboxIds.push(rawId);
        continue;
      }

      const reconciled = this.reconcilePair(canonical, candidate);
      if (this.comparator.sameMessage(reconciled, canonical)) {
        staleOutboxIds.push(rawId);
        continue;
      }

      if (!dirtyIds.has(String(reconciled.id))) {
        dirtyIds.add(String(reconciled.id));
        dirtyToUpsert.push(reconciled);
      }
      if (String(reconciled.id) !== rawId) {
        staleOutboxIds.push(rawId);
      }
    }

    return { dirtyToUpsert, staleOutboxIds, unresolvedMessageIds };
  }

  /**
   * Deduplicate an older canonical DB page against the current transcript by both
   * `id` and `MessageLogicalIdentity`. When an older canonical row collides with a
   * corrupted tail copy (e.g. re-stamped with reopen time or placed out of order),
   * remove the corrupted tail copy and keep the canonical row in its older position.
   */
  reconcilePrependOlder(older: readonly Message[], current: readonly Message[]): ReconcilePrependOlderResult {
    const currentById = new Map<string, { message: Message; index: number }>();
    const currentByLogical = new Map<string, { message: Message; index: number }>();
    for (let index = 0; index < current.length; index++) {
      const message = current[index];
      currentById.set(String(message.id), { message, index });
      const key = this.identity.keyOf(message);
      if (key && !currentByLogical.has(key)) currentByLogical.set(key, { message, index });
    }

    const removedCurrentIndices = new Set<number>();
    const replacedTailIds: MessageId[] = [];
    const seenOlderIds = new Set<string>();
    const seenOlderLogical = new Set<string>();
    const prefixed: Message[] = [];

    for (const olderMsg of older) {
      const olderId = String(olderMsg.id);
      const olderKey = this.identity.keyOf(olderMsg);
      if (seenOlderIds.has(olderId) || (olderKey && seenOlderLogical.has(olderKey))) continue;

      const collision = currentById.get(olderId) ?? (olderKey ? currentByLogical.get(olderKey) : undefined);
      if (collision) {
        const { message: curMsg, index: curIndex } = collision;
        const isCorruptedTail = this.isCorruptedTailDuplicate(olderMsg, curMsg, curIndex, current);
        if (isCorruptedTail) {
          removedCurrentIndices.add(curIndex);
          replacedTailIds.push(curMsg.id);
          seenOlderIds.add(olderId);
          if (olderKey) seenOlderLogical.add(olderKey);
          prefixed.push(olderMsg);
        } else {
          seenOlderIds.add(olderId);
          if (olderKey) seenOlderLogical.add(olderKey);
        }
        continue;
      }

      seenOlderIds.add(olderId);
      if (olderKey) seenOlderLogical.add(olderKey);
      prefixed.push(olderMsg);
    }

    const filteredCurrent = removedCurrentIndices.size === 0
      ? [...current]
      : current.filter((_, index) => !removedCurrentIndices.has(index));

    return { prefixed, filteredCurrent, replacedTailIds };
  }

  private isCorruptedTailDuplicate(
    olderCanonical: Message,
    currentCopy: Message,
    currentIndex: number,
    current: readonly Message[],
  ): boolean {
    if (this.preferDurableTerminalMessage(currentCopy, olderCanonical)) return true;

    const olderValid = this.timestamps.isValidTimestamp(olderCanonical.createdAt);
    const currentValid = this.timestamps.isValidTimestamp(currentCopy.createdAt);
    if (olderValid && currentValid && olderCanonical.createdAt < currentCopy.createdAt) {
      return true;
    }

    if (olderValid && currentIndex > 0) {
      for (let index = 0; index < currentIndex; index++) {
        const earlier = current[index];
        if (this.timestamps.isValidTimestamp(earlier.createdAt) && earlier.createdAt > olderCanonical.createdAt) {
          return true;
        }
      }
    }
    return false;
  }

  private reconcilePair(durable: Message, candidate: Message): Message {
    const durableLogical = this.identity.resolve(durable);
    const candidateLogical = this.identity.resolve(candidate);
    if (durableLogical && candidateLogical && durableLogical.key === candidateLogical.key) {
      const winner = this.identity.preferred(durable, candidate);
      const other = winner === candidate ? durable : candidate;
      let merged = this.timestamps.keepDurableCreatedAt(winner, other);
      const needStoredId = durableLogical.preserveStoredId && merged.id !== durable.id;
      const needProducer = !merged.producer && durable.producer !== undefined;
      if (needStoredId || needProducer) {
        merged = {
          ...merged,
          ...(needStoredId ? { id: durable.id } : {}),
          ...(needProducer ? { producer: durable.producer } : {}),
        } as Message;
      }
      return merged;
    }

    let merged = this.timestamps.keepDurableCreatedAt(candidate, durable);
    if (!merged.producer && durable.producer !== undefined) {
      merged = { ...merged, producer: durable.producer } as Message;
    }
    return merged;
  }

  private accumulate(byId: Map<string, Message>, byLogical: Map<string, Message>, message: Message): void {
    const idKey = String(message.id);
    const prevById = byId.get(idKey);
    byId.set(idKey, prevById ? this.reconcilePair(prevById, message) : message);

    const logical = this.identity.resolve(message);
    if (logical) {
      const prevByLogical = byLogical.get(logical.key);
      byLogical.set(logical.key, prevByLogical ? this.reconcilePair(prevByLogical, message) : message);
    }
  }

  private findDurable(
    message: Message,
    canonicalById: ReadonlyMap<string, Message>,
    canonicalByLogical: ReadonlyMap<string, Message>,
  ): Message | undefined {
    const logical = this.identity.resolve(message);
    if (logical) {
      const byLogical = canonicalByLogical.get(logical.key);
      if (byLogical) return byLogical;
      const byId = canonicalById.get(String(message.id));
      if (byId && !this.identity.resolve(byId)) return byId;
      return undefined;
    }
    return canonicalById.get(String(message.id));
  }

  private oldestCanonicalMessage(canonical: readonly Message[]): Message | undefined {
    let oldest: Message | undefined;
    for (const message of canonical) {
      if (!this.timestamps.isValidTimestamp(message.createdAt)) continue;
      if (!oldest || message.createdAt < oldest.createdAt) oldest = message;
    }
    return oldest ?? canonical[0];
  }

  private isExcludedPrePage(
    message: Message,
    liveIndex: number,
    firstCanonicalLiveIndex: number,
    oldestCanonical: Message,
    isRemote: boolean,
    existingDirty: ReadonlySet<string>,
  ): boolean {
    const msgValid = this.timestamps.isValidTimestamp(message.createdAt);
    const oldestValid = this.timestamps.isValidTimestamp(oldestCanonical.createdAt);
    const isDirty = existingDirty.has(String(message.id));

    if (isDirty) {
      if (msgValid && oldestValid) {
        return message.createdAt < oldestCanonical.createdAt;
      }
      if (!oldestValid) return false;
      return firstCanonicalLiveIndex >= 0 && liveIndex < firstCanonicalLiveIndex;
    }

    if (firstCanonicalLiveIndex >= 0 && liveIndex < firstCanonicalLiveIndex) return true;

    if (msgValid && oldestValid) {
      if (message.createdAt < oldestCanonical.createdAt) return true;
      if (message.createdAt === oldestCanonical.createdAt) {
        if (firstCanonicalLiveIndex >= 0) return false;
        return isRemote
          ? String(message.id).localeCompare(String(oldestCanonical.id)) <= 0
          : true;
      }
      return false;
    }
    return firstCanonicalLiveIndex < 0;
  }
}
