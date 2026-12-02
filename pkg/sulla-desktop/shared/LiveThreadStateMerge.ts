// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ReplySegmentIdentity } from './ReplySegmentIdentity';

type Identified = {
  id: string;
  kind?: string;
  replyStreamId?: string;
  replySegment?: number;
  replyDisposition?: 'interim' | 'final';
  _completed?: boolean;
};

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
const THREAD_FIELDS = ['title', 'providerId', 'agentId', 'runLocation', 'remote'] as const;

/**
 * Joins a stored thread state with the state the live chat holds. The one rule,
 * used by the renderer's restore and by the store's save of an incomplete chat:
 *
 * - Settings are the stored ones, except every field the live chat deliberately
 *   set (`live.settingsPatch`), which wins.
 * - Collections (messages, queue, staged, artifacts) merge by id: stored first,
 *   a live item with the same id wins, live-only items follow, and an id the
 *   live chat removed meanwhile never comes back from the stored copy.
 *
 * Pure: no I/O, no state beyond the removed message ids it is built with.
 */
export class LiveThreadStateMerge<S extends MergeableThreadState = MergeableThreadState> {
  private readonly replySegmentIdentity = new ReplySegmentIdentity();

  constructor(private readonly removedMessages: ReadonlySet<string> = new Set()) {}

  list<T extends Identified>(stored: readonly T[], live: readonly T[], removed: ReadonlySet<string> = this.removedMessages): T[] {
    const liveById = new Map(live.map(item => [item.id, item]));
    const storedById = new Map(stored.map(item => [item.id, item]));
    const keyOf = (item: T, sameId?: T): string => this.mergeKey(item, sameId);
    const liveByKey = new Map<string, T[]>();
    const liveKeyOrder: string[] = [];
    for (const item of live) {
      const key = keyOf(item, storedById.get(item.id));
      const aliases = liveByKey.get(key);
      if (aliases) aliases.push(item);
      else {
        liveKeyOrder.push(key);
        liveByKey.set(key, [item]);
      }
    }

    const storedByKey = new Map<string, T[]>();
    for (const item of stored) {
      const key = keyOf(item, liveById.get(item.id));
      const hasLive = liveByKey.has(key);
      if (!hasLive && (removed.has(item.id) || removed.has(key))) continue;
      const aliases = storedByKey.get(key);
      if (aliases) aliases.push(item);
      else storedByKey.set(key, [item]);
    }

    const merged: T[] = [];
    for (const [key, aliases] of storedByKey) {
      const liveAliases = liveByKey.get(key) ?? [];
      const candidates = [...aliases, ...liveAliases];
      const chosen = this.preferredReplyPayload(aliases, liveAliases);
      const firstPersisted = aliases.find(item => !removed.has(item.id) && !removed.has(key));
      const payload = this.preserveReplyMetadata(chosen, candidates);
      const id = firstPersisted?.id ?? payload.id;
      merged.push(payload.id === id ? payload : { ...payload, id } as T);
    }

    const storedKeys = new Set(storedByKey.keys());
    for (const key of liveKeyOrder) {
      if (storedKeys.has(key)) continue;
      const aliases = liveByKey.get(key);
      if (!aliases) continue;
      const payload = this.preferredReplyPayload([], aliases);
      merged.push(this.preserveReplyMetadata(payload, aliases));
    }
    return merged;
  }

  /** Exact ids bridge a legacy row to a newly tagged segment, but never infer identity from text. */
  private mergeKey<T extends Identified>(item: T, sameId?: T): string {
    const itemKey = this.replySegmentIdentity.key(item);
    const sameIdKey = sameId ? this.replySegmentIdentity.key(sameId) : undefined;
    if (sameId && sameId.id === item.id && (!itemKey || !sameIdKey)) {
      return itemKey ?? sameIdKey ?? this.replySegmentIdentity.collectionKey(item);
    }
    return this.replySegmentIdentity.collectionKey(item);
  }

  /** Prefer final disposition, then a completed payload; live ties still win over stored copies. */
  private preferredReplyPayload<T extends Identified>(stored: readonly T[], live: readonly T[]): T {
    let chosen = stored[0] ?? live[0];
    if (!chosen) throw new Error('Cannot select a payload from an empty reply segment group');

    for (const item of stored.slice(1)) {
      if (this.compareReplyFinality(item, chosen) > 0) chosen = item;
    }
    for (const item of live) {
      if (this.compareReplyFinality(item, chosen) >= 0) chosen = item;
    }
    return chosen;
  }

  private compareReplyFinality(left: Identified, right: Identified): number {
    if (left.replyDisposition && right.replyDisposition && left.replyDisposition !== right.replyDisposition) {
      return left.replyDisposition === 'final' ? 1 : -1;
    }
    const leftCompleted = left.kind === 'sulla' || left._completed === true;
    const rightCompleted = right.kind === 'sulla' || right._completed === true;
    return Number(leftCompleted) - Number(rightCompleted);
  }

  /** A legacy final can win payload selection while its same-ID live row supplies exact segment identity. */
  private preserveReplyMetadata<T extends Identified>(chosen: T, candidates: readonly T[]): T {
    if (this.replySegmentIdentity.key(chosen) || (chosen.kind !== 'sulla' && chosen.kind !== 'streaming')) return chosen;
    const identified = candidates.find(item => this.replySegmentIdentity.key(item));
    if (!identified) return chosen;
    return {
      ...chosen,
      replyStreamId: identified.replyStreamId,
      replySegment: identified.replySegment,
    } as T;
  }

  /** `stored` with the live chat's deliberate settings and collections merged in; `settingsPatch` is consumed. */
  state(stored: S, live: S): S {
    const patch: LiveThreadPatch = live.settingsPatch ?? {};
    const { settingsPatch: _stored, ...base } = stored;
    const removed = patch.removed ?? {};
    return {
      ...base,
      ...(patch.model && typeof patch.model === 'object' ? { model: patch.model } : {}),
      thread: {
        ...this.settings(stored.thread, patch),
        messages: this.list(stored.thread.messages ?? [], live.thread.messages ?? []),
        ...this.backendThread(stored, live),
      },
      queue:     this.list(stored.queue ?? [], live.queue ?? [], new Set(removed.queue)),
      staged:    this.list(stored.staged ?? [], live.staged ?? [], new Set(removed.staged)),
      artifacts: this.list(stored.artifacts ?? [], live.artifacts ?? [], new Set(removed.artifacts)),
    } as unknown as S;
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
