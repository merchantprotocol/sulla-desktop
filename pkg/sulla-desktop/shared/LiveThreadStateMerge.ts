// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ReplySegmentIdentity } from './ReplySegmentIdentity';

type Identified = { id: string; kind?: string; replyStreamId?: string; replySegment?: number };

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
    const keyOf = (item: T): string => this.replySegmentIdentity.collectionKey(item);
    const liveByKey = new Map(live.map(item => [keyOf(item), item]));
    const kept = stored.filter(item => liveByKey.has(keyOf(item)) ||
      (!removed.has(item.id) && !removed.has(keyOf(item))));
    const storedKeys = new Set(kept.map(keyOf));
    return [
      ...kept.map(item => {
        const liveItem = liveByKey.get(keyOf(item));
        return liveItem ? this.preferFinalReply(item, liveItem) : item;
      }),
      ...live.filter(item => !storedKeys.has(keyOf(item))),
    ];
  }

  private preferFinalReply<T extends Identified>(stored: T, live: T): T {
    if (stored.kind === 'sulla' && live.kind === 'streaming') return stored;

    return live;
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
