// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

type Identified = {
  id: string;
  createdAt?: unknown;
  kind?: unknown;
  role?: unknown;
  producer?: unknown;
  producerKind?: unknown;
  replyId?: unknown;
  segment?: unknown;
  attempt?: unknown;
  disposition?: unknown;
  replyDisposition?: unknown;
  metadata?: unknown;
};

type ProducerKey = { key: string; attempt: number; disposition: number };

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
 * - Collections merge by producer identity when present: assistant replies use
 *   replyId + segment, inputs use metadata.inputProducerId. Higher attempts
 *   win, then a final disposition; live wins a tie. Legacy items still merge by
 *   id, stored first, with live-only items following and live removals retained.
 *
 * Pure: no I/O, no state beyond the removed message ids it is built with.
 */
export class LiveThreadStateMerge<S extends MergeableThreadState = MergeableThreadState> {
  constructor(private readonly removedMessages: ReadonlySet<string> = new Set()) {}

  list<T extends Identified>(stored: readonly T[], live: readonly T[], removed: ReadonlySet<string> = this.removedMessages): T[] {
    const liveById = new Map(live.map(item => [item.id, item]));
    const storedByProducer = this.latestByProducer(stored);
    const liveByProducer = this.latestByProducer(live);
    const removedProducers = new Set<string>();
    for (const item of stored) {
      const producer = this.producerKey(item);
      if (producer && removed.has(item.id)) removedProducers.add(producer.key);
    }
    const merged: T[] = [];
    const storedIds = new Set<string>();
    const handledProducers = new Set<string>();

    for (const item of stored) {
      const producer = this.producerKey(item);
      if (producer) {
        if (handledProducers.has(producer.key)) continue;
        handledProducers.add(producer.key);

        const liveItem = liveByProducer.get(producer.key);
        if (liveItem) {
          const storedItem = storedByProducer.get(producer.key)!;
          merged.push(this.keepFirstCreatedAt(storedItem, this.preferredProducer(storedItem, liveItem)));
          storedIds.add(item.id);
          continue;
        }

        // If exactly one side has producer metadata, preserve the old id-based
        // behavior for that legacy representation. Two different producer keys
        // must never collapse merely because their UI ids happen to match.
        const liveLegacy = liveById.get(item.id);
        if (liveLegacy && !this.producerKey(liveLegacy)) {
          merged.push(this.keepFirstCreatedAt(item, liveLegacy));
          storedIds.add(item.id);
          continue;
        }
        if (removedProducers.has(producer.key)) continue;
        merged.push(storedByProducer.get(producer.key)!);
        storedIds.add(item.id);
        continue;
      }

      const liveItem = liveById.get(item.id);
      if (liveItem) {
        merged.push(this.keepFirstCreatedAt(item, liveItem));
        const liveProducer = this.producerKey(liveItem);
        if (liveProducer) handledProducers.add(liveProducer.key);
        storedIds.add(item.id);
      } else if (!removed.has(item.id)) {
        merged.push(item);
        storedIds.add(item.id);
      }
    }

    for (const item of live) {
      const producer = this.producerKey(item);
      if (producer) {
        if (handledProducers.has(producer.key)) continue;
        handledProducers.add(producer.key);
        merged.push(liveByProducer.get(producer.key)!);
      } else if (!storedIds.has(item.id)) {
        merged.push(item);
      }
    }
    return merged;
  }

  /**
   * The live copy of a stored row wins, except for when it happened. A chat that
   * remounts re-projects backend rows (the human's messages carry no backend
   * time) before its stored page arrives, stamping them with the reopen time.
   * The earliest finite createdAt is the moment the row first existed.
   */
  private keepFirstCreatedAt<T extends Identified>(stored: T, live: T): T {
    const storedAt = stored.createdAt;
    if (typeof storedAt !== 'number' || !Number.isFinite(storedAt)) return live;
    const liveAt = live.createdAt;
    if (typeof liveAt === 'number' && Number.isFinite(liveAt) && liveAt <= storedAt) return live;
    return { ...live, createdAt: storedAt };
  }

  private latestByProducer<T extends Identified>(items: readonly T[]): Map<string, T> {
    const latest = new Map<string, T>();
    for (const item of items) {
      const producer = this.producerKey(item);
      if (!producer) continue;
      const previous = latest.get(producer.key);
      if (!previous || this.preferredProducer(previous, item) === item) latest.set(producer.key, item);
    }
    return latest;
  }

  /** The later attempt wins; on the same attempt final beats interim, then the later collection entry wins. */
  private preferredProducer<T extends Identified>(current: T, candidate: T): T {
    const currentIdentity = this.producerKey(current)!;
    const candidateIdentity = this.producerKey(candidate)!;
    if (candidateIdentity.attempt !== currentIdentity.attempt) {
      return candidateIdentity.attempt > currentIdentity.attempt ? candidate : current;
    }
    if (candidateIdentity.disposition !== currentIdentity.disposition) {
      return candidateIdentity.disposition > currentIdentity.disposition ? candidate : current;
    }
    return candidate;
  }

  private producerKey(item: Identified): ProducerKey | undefined {
    const metadata = this.asRecord(item.metadata);
    const identity = this.asRecord(item.producer) ?? this.asRecord(metadata?.producer);
    const producerKind = identity?.producerKind ?? item.producerKind ?? metadata?.producerKind;
    const replyId = identity?.replyId ?? item.replyId ?? metadata?.replyId;
    const segment = identity?.segment ?? item.segment ?? metadata?.segment;
    if (producerKind === 'assistant_reply' && typeof replyId === 'string' &&
        typeof segment === 'number' && Number.isInteger(segment)) {
      const attemptValue = identity?.attempt ?? item.attempt ?? metadata?.attempt;
      const attempt = typeof attemptValue === 'number' && Number.isFinite(attemptValue) ? attemptValue : 0;
      const dispositionValue = identity?.disposition ?? item.disposition ?? item.replyDisposition ?? metadata?.disposition ?? metadata?.replyDisposition;
      const disposition = dispositionValue === 'final' ? 2
        : dispositionValue === 'interim' || dispositionValue === 'partial' ? 1
          : dispositionValue === 'superseded' ? -1 : 0;
      return { key: `assistant_reply:${ JSON.stringify([replyId, segment]) }`, attempt, disposition };
    }

    const inputProducerId = metadata?.inputProducerId;
    const isInput = item.kind === 'user' || item.role === 'user' || (item.kind === undefined && item.role === undefined);
    if (isInput && typeof inputProducerId === 'string' && inputProducerId.length > 0) {
      return { key: `input:${ JSON.stringify(inputProducerId) }`, attempt: 0, disposition: 0 };
    }
  }

  private asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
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
