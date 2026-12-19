// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  MessageLogicalIdentity,
  type IdentifiableMessageLike,
  type LogicalMessageKey,
} from './MessageLogicalIdentity';
import { MessageTimestampPolicy } from './MessageTimestampPolicy';

type Identified = IdentifiableMessageLike & {
  id: string;
  createdAt?: unknown;
  startedAt?: unknown;
};

/** Optional oldest-page boundary so pre-page live items are excluded rather than appended to the tail. */
export interface LiveThreadPageBoundary {
  hasMore: boolean;
  oldestCreatedAt?: number;
  /** Live message ids known to be dirty in the current session (never excluded when oldestCreatedAt is unavailable). */
  protectedLiveIds?: ReadonlySet<string>;
}

/** Collection item ids the live chat removed while the stored copy was unknown. */
export interface LiveThreadRemovals {
  queue?:     string[];
  staged?:    string[];
  artifacts?: string[];
}

/**
 * What the live chat DELIBERATELY set while it did not hold the thread's
 * stored copy (a database restore still pending, timed out, or cut short).
 * Human actions (rename, model / provider / agent pick, run location) and
 * intentional system writes (the remote-device binding) are recorded at the
 * action. Placeholders, defaults, normalisation and watchers never are.
 * `remote: null` means the live chat cleared the binding.
 */
export interface LiveThreadPatch<Model = unknown, Remote = unknown> {
  title?:       string;
  providerId?:  string | null;
  effort?:      string | null;
  agentId?:     string | null;
  runLocation?: 'vm' | 'container';
  model?:       Model;
  remote?:      Remote | null;
  removed?:     LiveThreadRemovals;
}

/** The parts of a stored thread state this merge reads. */
export interface MergeableThreadState {
  thread:         { messages: readonly Identified[]; backendThreadId?: string };
  model?:         unknown;
  queue?:         readonly Identified[];
  staged?:        readonly Identified[];
  artifacts?:     readonly Identified[];
  settingsPatch?: LiveThreadPatch;
}

/** Thread fields a live patch writes over the stored ones. */
const THREAD_FIELDS = ['title', 'providerId', 'effort', 'agentId', 'runLocation', 'remote'] as const;

/**
 * Joins a stored thread state with the state the live chat holds. The one rule,
 * used by the renderer's restore and by the store's save of an incomplete chat:
 *
 * - Settings are the stored ones, except every field the live chat deliberately
 *   set (`live.settingsPatch`), which wins.
 * - Collections merge by logical identity (`MessageLogicalIdentity`) when present:
 *   assistant replies use replyId + segment (superseded audit rows stay distinct),
 *   inputs use metadata.inputProducerId, and decision/file/pane/tool cards use
 *   their canonical entity ids (preserving stored.id on legacy id mismatches).
 *   Higher attempts win, then a final disposition; live wins a tie while keeping
 *   the earliest finite positive createdAt (`MessageTimestampPolicy`).
 * - Pre-page live items older than a bounded DB page are excluded rather than
 *   dumped at the tail; genuinely new unmatched live items splice chronologically.
 *
 * Pure: no I/O, no state beyond its injected policies and removed message ids.
 */
export class LiveThreadStateMerge<S extends MergeableThreadState = MergeableThreadState> {
  constructor(
    private readonly removedMessages: ReadonlySet<string> = new Set(),
    private readonly identity: MessageLogicalIdentity = new MessageLogicalIdentity(),
    private readonly timestamps: MessageTimestampPolicy = new MessageTimestampPolicy(),
  ) {}

  list<T extends Identified>(
    stored: readonly T[],
    live: readonly T[],
    removed: ReadonlySet<string> = this.removedMessages,
    pageBoundary?: LiveThreadPageBoundary,
  ): T[] {
    const liveById = new Map<string, T>();
    for (const item of live) liveById.set(item.id, item);

    const storedByLogical = this.identity.latestByKey(stored);
    const liveByLogical = this.identity.latestByKey(live);
    const storedIdsByLogical = this.idsByLogicalKey(stored);
    const liveIdsByLogical = this.idsByLogicalKey(live);

    const removedLogicalKeys = new Set<string>();
    for (const item of stored) {
      const logical = this.identity.resolve(item);
      if (logical && removed.has(item.id)) removedLogicalKeys.add(logical.key);
    }

    const merged: T[] = [];
    const storedIds = new Set<string>();
    const handledLogical = new Set<string>();

    for (const item of stored) {
      const logical = this.identity.resolve(item);
      if (logical) {
        if (handledLogical.has(logical.key)) {
          storedIds.add(item.id);
          continue;
        }
        handledLogical.add(logical.key);
        this.addAll(storedIds, storedIdsByLogical.get(logical.key));

        const storedItem = storedByLogical.get(logical.key)!;
        const liveItem = liveByLogical.get(logical.key);
        if (liveItem) {
          this.addAll(storedIds, liveIdsByLogical.get(logical.key));
          merged.push(this.mergeMatched(storedItem, liveItem, logical));
          continue;
        }

        // If exactly one side has logical metadata, preserve id-based matching
        // for that legacy representation. Two different logical keys must never
        // collapse merely because their UI ids happen to match.
        const liveLegacy = liveById.get(storedItem.id) ?? liveById.get(item.id);
        if (liveLegacy && !this.identity.resolve(liveLegacy)) {
          merged.push(this.mergeLegacyIdMatch(storedItem, liveLegacy));
          storedIds.add(liveLegacy.id);
          continue;
        }

        if (removedLogicalKeys.has(logical.key) || removed.has(storedItem.id)) continue;
        merged.push(storedItem);
        continue;
      }

      const liveItem = liveById.get(item.id);
      if (liveItem) {
        const liveLogical = this.identity.resolve(liveItem);
        if (liveLogical) {
          handledLogical.add(liveLogical.key);
          this.addAll(storedIds, liveIdsByLogical.get(liveLogical.key));
        }
        merged.push(this.mergeLegacyIdMatch(item, liveItem));
        storedIds.add(item.id);
      } else if (!removed.has(item.id)) {
        merged.push(item);
        storedIds.add(item.id);
      }
    }

    const firstMatchedLiveIndex = this.findFirstMatchedLiveIndex(live, storedIds, handledLogical);
    const oldestBoundary = pageBoundary?.hasMore
      ? (this.timestamps.isValidTimestamp(pageBoundary.oldestCreatedAt)
        ? pageBoundary.oldestCreatedAt
        : this.oldestValidCreatedAt(stored))
      : undefined;

    for (let index = 0; index < live.length; index++) {
      const item = live[index];
      const logical = this.identity.resolve(item);
      let candidate: T;
      if (logical) {
        if (handledLogical.has(logical.key)) continue;
        handledLogical.add(logical.key);
        candidate = liveByLogical.get(logical.key)!;
      } else {
        if (storedIds.has(item.id)) continue;
        storedIds.add(item.id);
        candidate = item;
      }

      if (this.isPrePageLiveItem(candidate, index, firstMatchedLiveIndex, pageBoundary, oldestBoundary)) {
        continue;
      }
      this.insertChronologically(merged, candidate);
    }

    return merged;
  }

  /** `stored` with the live chat's deliberate settings and collections merged in; `settingsPatch` is consumed. */
  state(stored: S, live: S, pageBoundary?: LiveThreadPageBoundary): S {
    const patch: LiveThreadPatch = live.settingsPatch ?? {};
    const { settingsPatch: _stored, ...base } = stored;
    const removed = patch.removed ?? {};
    return {
      ...base,
      ...(patch.model && typeof patch.model === 'object' ? { model: patch.model } : {}),
      thread: {
        ...this.settings(stored.thread, patch),
        messages: this.list(stored.thread.messages ?? [], live.thread.messages ?? [], this.removedMessages, pageBoundary),
        ...this.backendThread(stored, live),
      },
      queue:     this.list(stored.queue ?? [], live.queue ?? [], new Set(removed.queue)),
      staged:    this.list(stored.staged ?? [], live.staged ?? [], new Set(removed.staged)),
      artifacts: this.list(stored.artifacts ?? [], live.artifacts ?? [], new Set(removed.artifacts)),
    } as unknown as S;
  }

  private mergeMatched<T extends Identified>(storedItem: T, liveItem: T, logical: LogicalMessageKey): T {
    const winner = this.identity.preferred(storedItem, liveItem);
    const other = winner === liveItem ? storedItem : liveItem;
    let merged = this.timestamps.keepDurableCreatedAt(winner, other);

    const needStoredId = logical.preserveStoredId && merged.id !== storedItem.id;
    const needProducer = !merged.producer && storedItem.producer !== undefined;
    if (needStoredId || needProducer) {
      merged = {
        ...merged,
        ...(needStoredId ? { id: storedItem.id } : {}),
        ...(needProducer ? { producer: storedItem.producer } : {}),
      };
    }
    return merged;
  }

  private mergeLegacyIdMatch<T extends Identified>(storedItem: T, liveItem: T): T {
    let merged = this.timestamps.keepDurableCreatedAt(liveItem, storedItem);
    if (!merged.producer && storedItem.producer !== undefined) {
      merged = { ...merged, producer: storedItem.producer };
    }
    return merged;
  }

  private idsByLogicalKey<T extends Identified>(items: readonly T[]): Map<string, Set<string>> {
    const map = new Map<string, Set<string>>();
    for (const item of items) {
      const logical = this.identity.resolve(item);
      if (!logical) continue;
      let ids = map.get(logical.key);
      if (!ids) {
        ids = new Set<string>();
        map.set(logical.key, ids);
      }
      ids.add(item.id);
    }
    return map;
  }

  private addAll(target: Set<string>, source: ReadonlySet<string> | undefined): void {
    if (!source) return;
    for (const value of source) target.add(value);
  }

  private findFirstMatchedLiveIndex<T extends Identified>(
    live: readonly T[],
    storedIds: ReadonlySet<string>,
    handledLogical: ReadonlySet<string>,
  ): number {
    for (let index = 0; index < live.length; index++) {
      const item = live[index];
      if (storedIds.has(item.id)) return index;
      const logical = this.identity.resolve(item);
      if (logical && handledLogical.has(logical.key)) return index;
    }
    return -1;
  }

  private oldestValidCreatedAt<T extends Identified>(items: readonly T[]): number | undefined {
    let oldest: number | undefined;
    for (const item of items) {
      if (!this.timestamps.isValidTimestamp(item.createdAt)) continue;
      if (oldest === undefined || item.createdAt < oldest) oldest = item.createdAt;
    }
    return oldest;
  }

  private isPrePageLiveItem<T extends Identified>(
    candidate: T,
    liveIndex: number,
    firstMatchedLiveIndex: number,
    pageBoundary: LiveThreadPageBoundary | undefined,
    oldestBoundary: number | undefined,
  ): boolean {
    if (!pageBoundary?.hasMore) return false;
    if (oldestBoundary !== undefined && this.timestamps.isValidTimestamp(candidate.createdAt)) {
      return candidate.createdAt < oldestBoundary;
    }
    if (oldestBoundary === undefined && pageBoundary.protectedLiveIds?.has(candidate.id)) {
      return false;
    }
    return firstMatchedLiveIndex >= 0 && liveIndex < firstMatchedLiveIndex;
  }

  private insertChronologically<T extends Identified>(merged: T[], candidate: T): void {
    const candidateAt = this.timestamps.isValidTimestamp(candidate.createdAt) ? candidate.createdAt : undefined;
    if (candidateAt !== undefined) {
      const insertAt = merged.findIndex(existing =>
        this.timestamps.isValidTimestamp(existing.createdAt) && existing.createdAt > candidateAt,
      );
      if (insertAt >= 0) {
        merged.splice(insertAt, 0, candidate);
        return;
      }
    }
    merged.push(candidate);
  }

  private settings(thread: S['thread'], patch: LiveThreadPatch): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...thread };
    for (const key of THREAD_FIELDS) {
      if (!(key in patch)) continue;
      if (patch[key] === null && key === 'remote') delete merged.remote;
      else merged[key] = patch[key];
    }
    return merged;
  }

  /** The backend thread belongs to the live tab; the stored one is kept only when the live chat has none. */
  private backendThread(stored: S, live: S): { backendThreadId?: string } {
    const backendThreadId = live.thread.backendThreadId ?? stored.thread.backendThreadId;
    return backendThreadId ? { backendThreadId } : {};
  }
}
