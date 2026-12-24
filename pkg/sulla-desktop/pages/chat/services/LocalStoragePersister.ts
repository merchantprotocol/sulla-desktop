// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/*
  Hybrid persister: saves to both localStorage (phase-0 fallback) and
  PostgreSQL via IPC (durable backup when localStorage is evicted).

  Keys:
    chat:index              → array of ThreadId
    chat:thread:<ThreadId>  → ThreadState JSON
    chat:tab:<tabId>        → ThreadId (last active thread per tab)
*/

import { MemoryWaitNoticeStatus } from '@pkg/shared/agentReadinessStatus';
import { ChatPaneReferenceHydrator } from '@pkg/shared/chatPaneReference';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import type { ThreadHistoryPage, ThreadPersister, ThreadSaveDelta } from '../controller/ChatController';
import type { Message } from '../models/Message';
import type { ThreadState }     from '../models/Thread';
import type { ThreadId }        from '../types/chat';

const INDEX_KEY = 'chat:index';
const KEY = (id: ThreadId) => `chat:thread:${ id }`;
const TAB_KEY = (tabId: string) => `chat:tab:${ tabId }`;
const OUTBOX_KEY = (id: ThreadId) => `chat:outbox:${ id }`;

// One thread's cache blob may not squeeze every other thread out of
// localStorage. Only a bounded tail is cached; Postgres keeps history in
// per-message rows, and ordinary saves send only explicit message deltas.
// Sizes are in UTF-16 code units (what the ~5M-unit quota is measured in).
const MAX_THREAD_CACHE_UNITS = 1_500_000;
const CACHE_TAIL_MESSAGES = 60;
// Browser-cache-only marker on a capped copy (never sent to the DB). Reopening such a
// thread reads the full history from the DB. Older builds wrote the tail unmarked, so a
// cached copy of exactly CACHE_TAIL_MESSAGES messages is treated as possibly tail-only too.
const CACHE_TAIL_MARKER = 'cacheTailOnly';

// Startup GC target for all chat:thread:* blobs combined. Keeping the chat
// cache under this leaves headroom for tabs/history/theme keys in the same
// origin quota, so the first message of a new thread never lands on a
// quota that is already full.
const CHAT_CACHE_BUDGET_UNITS = 3_500_000;
const SAVE_DEBOUNCE_MS = 20;
const SAVE_RETRY_BASE_MS = 500;
const SAVE_RETRY_MAX_MS = 30_000;
const MAX_THREAD_OUTBOX_UNITS = 750_000;

interface DurableThreadOutbox {
  messageIds: string[];
  removedMessageIds: string[];
  messageVersions: Record<string, string>;
  removalVersions: Record<string, string>;
  /** Payloads are stored only for dirty rows not represented by the cached tail. */
  messages: Record<string, Message>;
}

export interface RestoredThreadOutbox {
  messageIds: string[];
  removedMessageIds: string[];
  messages: Message[];
  /** Snapshot lets unresolved ids be dropped only if no newer write replaced them. */
  messageVersions?: Record<string, string>;
}

interface PendingThreadSave {
  state: ThreadState | null;
  messages: Map<string, Message>;
  messageVersions: Map<string, string>;
  removedMessageIds: Map<string, string>;
  acknowledgements: Array<() => void>;
  retryAttempt: number;
  timer?: ReturnType<typeof setTimeout>;
  saving: boolean;
  /** Settles when the in-flight chat-messages:save IPC returns. */
  inFlight?: Promise<void>;
  /** Set by remove(): the thread is deleted, so this save must never reach the DB. */
  cancelled?: boolean;
}

/** Reports a durable-outbox payload the renderer could not keep across a relaunch. */
export interface OutboxLossNotice {
  /** Payloads refused because the outbox is at its cap; the live retry still holds them. */
  payloadsRefused(threadId: ThreadId, messageIds: readonly string[]): void;
  /** Ids dropped from the outbox with no payload left to replay; those edits are gone. */
  idsDropped(threadId: ThreadId, messageIds: readonly string[], reason: 'overflow' | 'unresolved'): void;
}

/**
 * Default notice: a console warning plus a visible chat status, once per thread
 * per kind for this renderer, so a long DB outage never loses edits silently.
 */
export class ChatStatusOutboxLossNotice implements OutboxLossNotice {
  static readonly REFUSED_STATUS = 'Some chat changes can\'t be saved offline right now. Keep this chat open until it reconnects so they aren\'t lost.';
  private readonly announced = new Set<string>();

  constructor(private readonly target: Pick<EventTarget, 'dispatchEvent'> | undefined = typeof window === 'undefined' ? undefined : window) {}

  payloadsRefused(threadId: ThreadId, messageIds: readonly string[]): void {
    if (!messageIds.length) return;
    console.warn(`[LocalStoragePersister] outbox full for threadId=${ threadId }; ${ messageIds.length } payload(s) are kept only in memory until the database accepts them`);
    this.announce(`refused:${ threadId }`, ChatStatusOutboxLossNotice.REFUSED_STATUS);
  }

  idsDropped(threadId: ThreadId, messageIds: readonly string[], reason: 'overflow' | 'unresolved'): void {
    if (!messageIds.length) return;
    console.warn(`[LocalStoragePersister] dropped ${ messageIds.length } unsaved outbox message(s) for threadId=${ threadId } (${ reason })`);
    if (reason === 'overflow') {
      // The live pending save still holds these; only relaunch durability is lost.
      this.announce(`refused:${ threadId }`, ChatStatusOutboxLossNotice.REFUSED_STATUS);
      return;
    }
    this.announce(`dropped:${ threadId }`, 'Some unsaved chat changes couldn\'t be recovered and were lost.');
  }

  private announce(key: string, detail: string): void {
    if (this.announced.has(key)) return;
    this.announced.add(key);
    try { this.target?.dispatchEvent(new CustomEvent('chat:status', { detail })); } catch { /* No window outside the renderer. */ }
  }
}

interface ThreadPageResult {
  state: ThreadState | null;
  page: ThreadHistoryPage;
}

/** True for a localStorage quota-exceeded failure (name or legacy code 22). */
function isQuotaError(e: unknown): boolean {
  return e instanceof DOMException &&
    (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22);
}

/** Fire-and-forget: record tab→thread links on their History rows. */
function linkHistoryThreads(links: { id: string; threadId: string }[]): void {
  if (links.length === 0) return;
  try {
    ipcRenderer.send('conversation-history:link-threads', links);
  } catch { /* IPC unavailable outside Electron */ }
}

export class LocalStoragePersister implements ThreadPersister {
  private readonly pendingSaves = new Map<ThreadId, PendingThreadSave>();
  private outboxVersion = 0;

  /** Chips read back from the cache or the DB are re-validated before the transcript sees them. */
  constructor(
    private readonly chips: ChatPaneReferenceHydrator = new ChatPaneReferenceHydrator(),
    private readonly lossNotice: OutboxLossNotice = new ChatStatusOutboxLossNotice(),
  ) {
    try {
      this.gcOnce();
    } catch (e) { console.warn('[LocalStoragePersister] startup GC failed:', e); }
  }

  save(state: ThreadState): void {
    // Compatibility for legacy callers: upsert at most the cache tail. Omitted
    // history is not interpreted as a delete operation.
    const cacheState = this.boundCacheState(state);
    this.saveDelta({
      state: { ...cacheState, thread: { ...cacheState.thread, messages: [] } },
      cacheState,
      messages: cacheState.thread.messages,
      removedMessageIds: [],
    }, () => {});
  }

  /** A fork creates a new thread, so every included row is new in that thread. */
  saveForkSnapshot(state: ThreadState): void {
    const cacheState = this.boundCacheState(state);
    this.saveDelta({
      state: { ...state, thread: { ...state.thread, messages: [] } },
      cacheState,
      messages: state.thread.messages,
      removedMessageIds: [],
    }, () => {});
  }

  saveDelta(delta: ThreadSaveDelta, acknowledge: () => void): void {
    const threadId = delta.state.thread.id;
    const cacheState = this.boundCacheState(delta.cacheState);
    const messages = MemoryWaitNoticeStatus.filterTransient(delta.messages);
    const pending = this.pendingSaves.get(threadId) ?? {
      state: null,
      messages: new Map<string, Message>(),
      messageVersions: new Map<string, string>(),
      removedMessageIds: new Map<string, string>(),
      acknowledgements: [],
      retryAttempt: 0,
      saving: false,
    };
    pending.state = delta.state;
    const outbox = this.readOutboxRecord(threadId);
    const messageIds = new Set(outbox.messageIds);
    const removedIds = new Set(outbox.removedMessageIds);
    const messageVersions = { ...outbox.messageVersions };
    const removalVersions = { ...outbox.removalVersions };
    const outboxMessages = { ...outbox.messages };
    for (const message of messages) {
      const id = String(message.id);
      const version = this.nextOutboxVersion();
      pending.messages.set(id, message);
      pending.messageVersions.set(id, version);
      pending.removedMessageIds.delete(id);
      messageIds.add(id);
      removedIds.delete(id);
      messageVersions[id] = version;
      delete removalVersions[id];
      // Reconcile this payload with the actual cache after its synchronous write.
      outboxMessages[id] = message;
    }
    for (const id of delta.removedMessageIds) {
      const key = String(id);
      const version = this.nextOutboxVersion();
      pending.messages.delete(key);
      pending.messageVersions.delete(key);
      pending.removedMessageIds.set(key, version);
      messageIds.delete(key);
      removedIds.add(key);
      delete messageVersions[key];
      delete outboxMessages[key];
      removalVersions[key] = version;
    }
    pending.acknowledgements.push(acknowledge);
    this.pendingSaves.set(threadId, pending);

    // Settings placeholders are not a restorable cache entry.
    let writtenTail: Message[] | null = null;
    if (!cacheState.settingsPatch) {
      try {
        writtenTail = this.writeCappedCache(cacheState);
        this.touchIndex(threadId);
      } catch {
        // The durable delta must still be sent if the browser cache is unavailable.
        console.warn(`[LocalStoragePersister] cache write failed for threadId=${ threadId }; relying on DB`);
      }
    }
    if (!cacheState.settingsPatch) {
      const cachedMessages = writtenTail
        ? new Map(writtenTail.map(message => [String(message.id), message]))
        : this.readCachedMessages(threadId);
      for (const id of messageIds) {
        const pendingMessage = pending.messages.get(id);
        const cachedMessage = cachedMessages.get(id);
        if (pendingMessage) {
          if (cachedMessage && this.sameMessagePayload(cachedMessage, pendingMessage)) delete outboxMessages[id];
          else outboxMessages[id] = pendingMessage;
        }
      }
    } else {
      // A settings patch marks the cache entry as a restore placeholder, so
      // it cannot be relied on to carry even a row that would normally be in
      // the tail.
      for (const id of messageIds) {
        const pendingMessage = pending.messages.get(id);
        if (pendingMessage) outboxMessages[id] = pendingMessage;
      }
    }
    // The write-ahead record is synchronous: a renderer teardown after this
    // call can still replay edits to rows outside the bounded cache tail and
    // explicit removals. Cache first, then record the delta before dispatch.
    this.writeOutboxRecord(threadId, {
      messageIds: [...messageIds],
      removedMessageIds: [...removedIds],
      messageVersions,
      removalVersions,
      messages: outboxMessages,
    });
    this.scheduleSave(threadId, SAVE_DEBOUNCE_MS);
  }

  /** Read the durable unacknowledged ids/removals after history restoration settles. */
  readOutbox(id: ThreadId): RestoredThreadOutbox {
    const outbox = this.readOutboxRecord(id);
    const savedMessages = new Map(Object.entries(outbox.messages));
    // Include payloads still present in the cached tail. The canonical page
    // merge may omit old cached rows when its byte budget is smaller than 60.
    const cached = this.readCachedMessages(id);
    const wanted = new Set(outbox.messageIds);
    for (const [key, message] of cached) if (wanted.has(key) && !savedMessages.has(key)) savedMessages.set(key, message);
    return {
      messageIds: outbox.messageIds,
      removedMessageIds: outbox.removedMessageIds,
      messages: [...savedMessages.values()],
      messageVersions: { ...outbox.messageVersions },
    };
  }

  /** Drop unreplayable message ids without deleting a newer outbox version. */
  dropUnresolvedOutboxMessages(
    id: ThreadId,
    unresolvedIds: readonly string[],
    expectedVersions: Readonly<Record<string, string | undefined>>,
  ): void {
    if (!unresolvedIds.length) return;
    const current = this.readOutboxRecord(id);
    const messageIds = new Set(current.messageIds);
    const removedMessageIds = new Set(current.removedMessageIds);
    const messageVersions = { ...current.messageVersions };
    const removalVersions = { ...current.removalVersions };
    const messages = { ...current.messages };
    const droppedIds: string[] = [];
    for (const messageId of new Set(unresolvedIds.map(String))) {
      if (!messageIds.has(messageId)) continue;
      const expectedVersion = expectedVersions[messageId] ?? null;
      const currentVersion = current.messageVersions[messageId] ?? null;
      if (currentVersion !== expectedVersion) continue;
      messageIds.delete(messageId);
      delete messageVersions[messageId];
      delete messages[messageId];
      droppedIds.push(messageId);
    }
    if (!droppedIds.length) return;
    if (messageIds.size === 0 && removedMessageIds.size === 0) {
      try { localStorage.removeItem(OUTBOX_KEY(id)); } catch { /* Storage is best-effort. */ }
    } else {
      this.writeOutboxRecord(id, {
        messageIds: [...messageIds],
        removedMessageIds: [...removedMessageIds],
        messageVersions,
        removalVersions,
        messages,
      });
    }
    this.lossNotice.idsDropped(id, droppedIds, 'unresolved');
  }

  /** Refresh the bounded localStorage cache without triggering a DB write; skips if an unacknowledged outbox exists. */
  refreshCache(state: ThreadState): void {
    const threadId = state.thread?.id;
    if (!threadId || state.settingsPatch) return;
    const outbox = this.readOutboxRecord(threadId);
    if (outbox.messageIds.length > 0 || outbox.removedMessageIds.length > 0) return;
    if (this.pendingSaves.has(threadId)) return;
    try {
      this.writeCappedCache(this.boundCacheState(state));
      this.touchIndex(threadId);
    } catch {
      console.warn(`[LocalStoragePersister] cache refresh failed for threadId=${ threadId }`);
    }
  }

  /** Clear outbox message ids that already reconciled to durable DB state without firing a loss notice. */
  acknowledgeOutboxMessages(id: ThreadId, messageIds: readonly string[]): void {
    if (!messageIds.length) return;
    const pending = this.pendingSaves.get(id);
    const current = this.readOutboxRecord(id);
    const nextIds = new Set(current.messageIds);
    const messageVersions = { ...current.messageVersions };
    const messages = { ...current.messages };
    let changed = false;
    for (const rawId of new Set(messageIds.map(String))) {
      if (!nextIds.has(rawId) || pending?.messages.has(rawId)) continue;
      nextIds.delete(rawId);
      delete messageVersions[rawId];
      delete messages[rawId];
      changed = true;
    }
    if (!changed) return;
    if (nextIds.size === 0 && current.removedMessageIds.length === 0) {
      try { localStorage.removeItem(OUTBOX_KEY(id)); } catch { /* Storage is best-effort. */ }
    } else {
      this.writeOutboxRecord(id, {
        messageIds: [...nextIds],
        removedMessageIds: current.removedMessageIds,
        messageVersions,
        removalVersions: current.removalVersions,
        messages,
      });
    }
  }

  flushThread(id: ThreadId): void {
    const pending = this.pendingSaves.get(id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = undefined;
    void this.sendPendingSave(id, pending);
  }


  load(id: ThreadId): ThreadState | null {
    try {
      const startedAt = Date.now();
      const raw = localStorage.getItem(KEY(id));
      if (raw) {
        const state = this.boundCacheState(this.chips.threadState(JSON.parse(raw) as ThreadState));
        console.info(`[LocalStoragePersister] open threadId=${ id } messages=${ state.thread.messages.length } bytes≈${ raw.length * 2 } ms=${ Date.now() - startedAt } source=cache`);
        return state;
      }

      // localStorage miss — ThreadDbRestore handles the paged DB fallback.
      return null;
    } catch { return null; }
  }

  /** True when a cached copy may hold only the recent tail of a longer DB thread. */
  isTailOnlyCache(state: ThreadState): boolean {
    return (state as unknown as Record<string, unknown>)[CACHE_TAIL_MARKER] === true
      || state.partialHistory === true
      || state.thread?.messages?.length === CACHE_TAIL_MESSAGES;
  }

  /** Return the newest DB page, or the bounded cache tail, with its opaque older-page cursor. */
  async loadPageAsync(id: ThreadId, opts: { preferDatabase?: boolean } = {}): Promise<ThreadPageResult | null> {
    try {
      const startedAt = Date.now();
      // Try localStorage first, unless the caller needs the current DB head behind a cached tail.
      const raw = opts.preferDatabase ? null : localStorage.getItem(KEY(id));
      if (raw) {
        const state = this.boundCacheState(this.chips.threadState(JSON.parse(raw) as ThreadState));
        console.info(`[LocalStoragePersister] open threadId=${ id } messages=${ state.thread.messages.length } bytes≈${ raw.length * 2 } ms=${ Date.now() - startedAt } source=cache`);
        return { state, page: { hasMore: this.isTailOnlyCache(state), cursor: null } };
      }

      // localStorage miss — load from database. An IPC/DB failure is NOT
      // "not found": throw so callers keep their tab→thread pointer instead
      // of forgetting a conversation just because Postgres wasn't up yet.
      const result = await ipcRenderer.invoke('chat-messages:load', id);
      if (!result?.success) throw new Error(result?.error || 'chat-messages:load failed');
      if (result.data) {
        const hydrated = this.chips.threadState(result.data as ThreadState);
        const loaded = {
          ...hydrated,
          thread: {
            ...hydrated.thread,
            messages: MemoryWaitNoticeStatus.filterTransient(hydrated.thread.messages),
          },
        };
        const page: ThreadHistoryPage = {
          hasMore: result.page?.hasMore === true,
          cursor: typeof result.page?.cursor === 'string' ? result.page.cursor : null,
        };
        if (page.hasMore) loaded.partialHistory = true;
        else delete loaded.partialHistory;
        const bytes = typeof result.approxBytes === 'number' ? result.approxBytes : 0;
        console.info(`[LocalStoragePersister] open threadId=${ id } messages=${ loaded.thread.messages.length } bytes≈${ bytes } ms=${ Date.now() - startedAt }`);
        // Restore to localStorage for next time
        if (!opts.preferDatabase) {
          try { this.writeCappedCache(loaded); this.touchIndex(id); }
          catch (e) { console.warn('[LocalStoragePersister] Could not restore to localStorage:', e); }
        }
        return { state: loaded, page };
      }
      return null;
    } catch (err) {
      console.error('[LocalStoragePersister] Async load failed:', err);
      throw err;
    }
  }

  /** Backward-compatible state-only loader; database reads are still page-bounded. */
  async loadAsync(id: ThreadId, opts: { preferDatabase?: boolean } = {}): Promise<ThreadState | null> {
    return (await this.loadPageAsync(id, opts))?.state ?? null;
  }

  private scheduleSave(threadId: ThreadId, delayMs: number): void {
    const pending = this.pendingSaves.get(threadId);
    if (!pending || pending.cancelled) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      void this.sendPendingSave(threadId, pending);
    }, delayMs);
  }

  private sendPendingSave(threadId: ThreadId, pending: PendingThreadSave): Promise<void> {
    if (pending.cancelled || pending.saving || this.pendingSaves.get(threadId) !== pending || !pending.state) return Promise.resolve();
    pending.saving = true;
    const inFlight = this.dispatchPendingSave(threadId, pending);
    pending.inFlight = inFlight;
    return inFlight;
  }

  private async dispatchPendingSave(threadId: ThreadId, pending: PendingThreadSave): Promise<void> {
    const sentState = pending.state;
    // sendPendingSave only dispatches when state is set; this guard narrows the type for the IPC contract.
    if (!sentState) { pending.saving = false; pending.inFlight = undefined; return; }
    const sentMessages = new Map(pending.messages);
    const sentMessageVersions = new Map(pending.messageVersions);
    const sentRemovals = new Map(pending.removedMessageIds);
    const sentAcknowledgements = [...pending.acknowledgements];
    try {
      const unmeasured = {
        state: sentState,
        messages: [...sentMessages.values()],
        removedMessageIds: [...sentRemovals.keys()],
      };
      // This JSON-safe copy is bounded by changed ids and metadata, never by transcript length.
      const deltaJson = JSON.stringify(unmeasured);
      if (deltaJson === undefined) throw new Error('Chat delta is not serializable');
      const approxBytes = deltaJson.length * 2;
      const delta = { ...(JSON.parse(deltaJson) as typeof unmeasured), approxBytes };
      console.info(`[LocalStoragePersister] save threadId=${ threadId } messages=${ sentMessages.size } bytes≈${ approxBytes }`);
      const result = await ipcRenderer.invoke('chat-messages:save', threadId, delta);
      if (!result?.success) throw new Error(result?.error || 'chat-messages:save failed');

      this.acknowledgeOutbox(threadId, sentMessageVersions, sentRemovals);

      for (const [id, message] of sentMessages) {
        if (pending.messages.get(id) === message && pending.messageVersions.get(id) === sentMessageVersions.get(id)) {
          pending.messages.delete(id);
          pending.messageVersions.delete(id);
        }
      }
      for (const [id, version] of sentRemovals) {
        if (pending.removedMessageIds.get(id) === version) pending.removedMessageIds.delete(id);
      }
      if (pending.state === sentState) pending.state = null;
      pending.retryAttempt = 0;
      pending.acknowledgements = pending.acknowledgements.filter(callback => !sentAcknowledgements.includes(callback));
      for (const acknowledge of sentAcknowledgements) acknowledge();
    } catch (error) {
      if (pending.cancelled) return;
      pending.retryAttempt++;
      const delay = Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_BASE_MS * (2 ** Math.min(6, pending.retryAttempt - 1)));
      console.warn(`[LocalStoragePersister] delta save unavailable for threadId=${ threadId }; retry in ${ delay }ms`);
      this.scheduleSave(threadId, delay);
    } finally {
      pending.saving = false;
      pending.inFlight = undefined;
      if (pending.cancelled) {
        if (pending.timer) clearTimeout(pending.timer);
        pending.timer = undefined;
        return;
      }
      const hasPendingDelta = pending.state !== null || pending.messages.size > 0 || pending.removedMessageIds.size > 0;
      if (!hasPendingDelta && pending.acknowledgements.length === 0) {
        if (pending.timer) clearTimeout(pending.timer);
        this.pendingSaves.delete(threadId);
      } else if (!pending.timer) {
        this.scheduleSave(threadId, SAVE_DEBOUNCE_MS);
      }
    }
  }

  private boundCacheState(state: ThreadState): ThreadState {
    const sourceMessages = Array.isArray(state.thread?.messages) ? state.thread.messages : [];
    const messages = MemoryWaitNoticeStatus.filterTransient(sourceMessages);
    // Keep the full 60-row persistence tail. MessageWindow's renderer window
    // is intentionally 50 turns, but applying it here silently dropped ten
    // cache rows before the next transcript ever rendered.
    const windowed = messages.slice(-CACHE_TAIL_MESSAGES);
    const metadata = { ...state, thread: { ...state.thread, messages: [] } };
    const budget = Math.max(0, MAX_THREAD_CACHE_UNITS - JSON.stringify(metadata).length - 4);
    const bounded: typeof windowed = [];
    let units = 0;
    for (let i = windowed.length - 1; i >= 0; i--) {
      const messageUnits = JSON.stringify(windowed[i]).length;
      const nextUnits = messageUnits + (bounded.length > 0 ? 1 : 0);
      if (units + nextUnits > budget) break;
      bounded.unshift(windowed[i]);
      units += nextUnits;
    }
    const partial = state.partialHistory === true || bounded.length < messages.length;
    return {
      ...state,
      ...(partial ? { partialHistory: true } : {}),
      thread: { ...state.thread, messages: bounded },
    };
  }

  /** Cap the in-memory tail before the only complete cache serialization. */
  private writeCappedCache(input: ThreadState): Message[] | null {
    const sourceMessages = Array.isArray(input.thread?.messages) ? input.thread.messages : [];
    const allMessages = MemoryWaitNoticeStatus.filterTransient(sourceMessages);
    const windowed = allMessages.slice(-CACHE_TAIL_MESSAGES);
    const baseMetadata = { ...input, thread: { ...input.thread, messages: [] } };
    const metadataUnits = JSON.stringify({
      ...baseMetadata,
      [CACHE_TAIL_MARKER]: true,
      partialHistory: true,
    }).length;
    const budget = Math.max(0, MAX_THREAD_CACHE_UNITS - metadataUnits - 4);
    const tail: Message[] = [];
    let units = 0;
    for (let i = windowed.length - 1; i >= 0; i--) {
      const message = windowed[i];
      const messageUnits = JSON.stringify(message).length;
      if (tail.length > 0 && units + messageUnits > budget) break;
      tail.unshift(message);
      units += messageUnits + (tail.length > 1 ? 1 : 0);
    }
    const partial = input.partialHistory === true || tail.length < allMessages.length;
    let cacheJson = JSON.stringify({
      ...baseMetadata,
      ...(partial ? { [CACHE_TAIL_MARKER]: true, partialHistory: true } : {}),
      thread: { ...baseMetadata.thread, messages: tail },
    });
    while (cacheJson.length > MAX_THREAD_CACHE_UNITS && tail.length > 1) {
      tail.shift();
      cacheJson = JSON.stringify({
        ...baseMetadata,
        [CACHE_TAIL_MARKER]: true,
        partialHistory: true,
        thread: { ...baseMetadata.thread, messages: tail },
      });
    }
    if (cacheJson.length > MAX_THREAD_CACHE_UNITS) {
      console.warn(`[LocalStoragePersister] threadId=${ input.thread.id } newest message exceeds cache cap; relying on DB`);
      return null;
    }
    const wrote = this.setItemWithEviction(KEY(input.thread.id), cacheJson, input.thread.id);
    if (partial && input.partialHistory !== true) {
      console.info(`[LocalStoragePersister] threadId=${ input.thread.id } cache capped to ${ tail.length } messages`);
    }
    return wrote ? tail : null;
  }

  private touchIndex(threadId: ThreadId): void {
    try {
      const index = this.readIndex();
      if (index[0] !== threadId) localStorage.setItem(INDEX_KEY, JSON.stringify([threadId, ...index.filter(id => id !== threadId)]));
    } catch (error) { console.warn('[LocalStoragePersister] index update failed:', error); }
  }

  list(): ThreadState[] {
    const out: ThreadState[] = [];
    for (const id of this.readIndex()) {
      const s = this.load(id);
      if (s) out.push(s);
    }
    // Most-recently-updated first
    out.sort((a, b) => b.thread.updatedAt - a.thread.updatedAt);
    return out;
  }

  /** True when this renderer has written the thread's cache before (it was a real transcript, not a blank pointer). */
  isKnownThread(id: ThreadId): boolean {
    return this.readIndex().includes(id);
  }

  remove(id: ThreadId): void {
    // A debounced or retrying delta would otherwise recreate the deleted
    // conversation's header when the DB comes back. Cancel it first, and let
    // an already-dispatched save settle before the delete so the delete wins.
    const inFlight = this.cancelPendingSave(id);
    try {
      localStorage.removeItem(KEY(id));
      localStorage.removeItem(OUTBOX_KEY(id));
      const index = this.readIndex().filter(x => x !== id);
      localStorage.setItem(INDEX_KEY, JSON.stringify(index));
    } catch {}

    // Also delete from database (fire-and-forget)
    const deleteFromDatabase = (): Promise<unknown> => ipcRenderer.invoke('chat-messages:delete', id);
    try {
      void (inFlight ? inFlight.then(deleteFromDatabase) : deleteFromDatabase())
        .catch(err => console.error('[LocalStoragePersister] DB delete failed:', err));
    } catch { /* IPC unavailable outside Electron */ }
  }

  /** Stop the thread's debounce/retry timer and forget its queued delta; returns any in-flight save. */
  private cancelPendingSave(id: ThreadId): Promise<void> | null {
    const pending = this.pendingSaves.get(id);
    if (!pending) return null;
    pending.cancelled = true;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = undefined;
    pending.acknowledgements = [];
    this.pendingSaves.delete(id);
    return pending.inFlight ? pending.inFlight.catch(() => undefined) : null;
  }

  /** Remember which thread was last active in a given tab. Also records the
   *  link on the tab's History row so the conversation stays reachable even
   *  if this renderer's localStorage loses the pointer. */
  setTabThread(tabId: string, threadId: ThreadId): void {
    try {
      localStorage.setItem(TAB_KEY(tabId), threadId);
    } catch (e) { console.error('[LocalStoragePersister] setTabThread failed:', e); }
    linkHistoryThreads([{ id: tabId, threadId }]);
  }

  /**
   * Find the tab that displays a conversation, given either the chat thread
   * id (chat:tab:* pointers) or the backend graph thread id the persona
   * stores per tab (chat_threadId_<agent>_<tabId>) — History lists both kinds.
   */
  findTabForThread(threadId: string): string | null {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || localStorage.getItem(k) !== threadId) continue;
        if (k.startsWith('chat:tab:')) return k.slice('chat:tab:'.length);
        const m = /^chat_threadId_[^_]+_(.+)$/.exec(k);
        if (m) return m[1];
      }
    } catch { /* unavailable */ }
    return null;
  }

  /** Look up the last active thread id for a tab, or null if none. */
  getTabThread(tabId: string): ThreadId | null {
    try {
      const raw = localStorage.getItem(TAB_KEY(tabId));
      return raw ? (raw as ThreadId) : null;
    } catch { return null; }
  }

  /** Forget the tab→thread pointer. Used when the target thread is missing
   *  so subsequent reopens don't keep chasing a stale id. */
  clearTabThread(tabId: string): void {
    try { localStorage.removeItem(TAB_KEY(tabId)); } catch { /* ignore */ }
  }

  /**
   * Write a thread blob, self-healing when localStorage is full.
   *
   * localStorage has no pruning of its own: the index grows unbounded and every
   * thread ever opened keeps its `chat:thread:*` blob forever. Once the ~5-10MB
   * quota fills, EVERY subsequent write throws QuotaExceededError. We recover by
   * evicting the least-recently-saved threads (index tail) and retrying.
   * The durable copy lives in Postgres (chat-messages:save via IPC), so evicting
   * a localStorage blob only costs a DB round-trip on next load, never data.
   */
  private setItemWithEviction(key: string, value: string, keepId: ThreadId): boolean {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (e) {
      if (!isQuotaError(e)) throw e;
    }

    // Evict least-recently-saved threads (tail first) until the write succeeds or we run out.
    const index = this.readIndex().filter(id => id !== keepId);
    const evictedIds: ThreadId[] = [];
    for (let i = index.length - 1; i >= 0; i--) {
      const evictId = index[i];
      // A cache tail can contain the payload for an outbox id, so it is not
      // safe to evict while that thread still has unacknowledged deltas.
      if (localStorage.getItem(OUTBOX_KEY(evictId))) continue;
      localStorage.removeItem(KEY(evictId));
      evictedIds.push(evictId);
      try {
        localStorage.setItem(key, value);
        console.warn(`[LocalStoragePersister] localStorage full — evicted ${ index.length - i } old thread(s) to make room`);
        // Drop the evicted ids from the persisted index so they aren't chased on load.
        const evicted = new Set(evictedIds);
        const survivors = this.readIndex().filter(id => !evicted.has(id));
        try { localStorage.setItem(INDEX_KEY, JSON.stringify(survivors)); } catch { /* index write best-effort */ }
        return true;
      } catch (e) {
        if (!isQuotaError(e)) throw e;
        // still full — keep evicting
      }
    }
    // Couldn't fit even after evicting everything else; give up on localStorage.
    // The DB backup below still persists this thread.
    console.warn('[LocalStoragePersister] localStorage still full after evicting all other threads — relying on DB backup');
    return false;
  }

  private readIndex(): ThreadId[] {
    try {
      const raw = localStorage.getItem(INDEX_KEY);
      return raw ? JSON.parse(raw) as ThreadId[] : [];
    } catch { return []; }
  }

  private readOutboxRecord(id: ThreadId): DurableThreadOutbox {
    const empty: DurableThreadOutbox = { messageIds: [], removedMessageIds: [], messageVersions: {}, removalVersions: {}, messages: {} };
    try {
      const raw = localStorage.getItem(OUTBOX_KEY(id));
      if (!raw) return empty;
      const parsed = JSON.parse(raw) as Partial<DurableThreadOutbox>;
      const rawMessageIds = Array.isArray(parsed.messageIds) ? parsed.messageIds.filter((value): value is string => typeof value === 'string') : [];
      const rawRemovedMessageIds = Array.isArray(parsed.removedMessageIds) ? parsed.removedMessageIds.filter((value): value is string => typeof value === 'string') : [];
      const messageVersions = this.validVersions(parsed.messageVersions);
      const removalVersions = this.validVersions(parsed.removalVersions);
      const rawMessages = parsed.messages && typeof parsed.messages === 'object' ? parsed.messages as Record<string, Message> : {};
      const allIds = new Set([
        ...rawMessageIds,
        ...rawRemovedMessageIds,
        ...Object.keys(messageVersions),
        ...Object.keys(removalVersions),
        ...Object.keys(rawMessages),
      ]);
      const transientIds = new Set([...allIds].filter(id =>
        MemoryWaitNoticeStatus.isTransientMessage({ id }) || MemoryWaitNoticeStatus.isTransientMessage(rawMessages[id])));
      const messages = Object.fromEntries(Object.entries(rawMessages).filter(([id, message]) =>
        !transientIds.has(id) && !MemoryWaitNoticeStatus.isTransientMessage(message))) as Record<string, Message>;
      return {
        messageIds: rawMessageIds.filter(id => !transientIds.has(id)),
        removedMessageIds: rawRemovedMessageIds.filter(id => !transientIds.has(id)),
        messageVersions: Object.fromEntries(Object.entries(messageVersions).filter(([id]) => !transientIds.has(id))),
        removalVersions: Object.fromEntries(Object.entries(removalVersions).filter(([id]) => !transientIds.has(id))),
        messages,
      };
    } catch { return empty; }
  }

  private readCachedMessages(id: ThreadId): Map<string, Message> {
    try {
      const raw = localStorage.getItem(KEY(id));
      if (!raw) return new Map();
      const cached = JSON.parse(raw) as ThreadState;
      return new Map(MemoryWaitNoticeStatus.filterTransient(cached.thread?.messages ?? []).map(message => [String(message.id), message]));
    } catch { return new Map(); }
  }

  private nextOutboxVersion(): string {
    const sequence = (++this.outboxVersion).toString(36);
    const random = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
    return `${ Date.now().toString(36) }-${ sequence }-${ random }`;
  }

  private sameMessagePayload(left: Message, right: Message): boolean {
    if (left === right) return true;
    try { return JSON.stringify(left) === JSON.stringify(right); }
    catch { return left === right; }
  }

  private validVersions(input: unknown): Record<string, string> {
    if (!input || typeof input !== 'object') return {};
    return Object.fromEntries(Object.entries(input).filter((entry): entry is [string, string] =>
      typeof entry[1] === 'string' && entry[1].length > 0,
    ));
  }

  private writeOutboxRecord(id: ThreadId, outbox: DurableThreadOutbox): void {
    try {
      const messageIds = [...new Set(outbox.messageIds)];
      const removedMessageIds = [...new Set(outbox.removedMessageIds)];
      const messageVersions = { ...outbox.messageVersions };
      const removalVersions = { ...outbox.removalVersions };
      const messages = { ...outbox.messages };
      const serialize = (): string => JSON.stringify({ messageIds, removedMessageIds, messageVersions, removalVersions, messages });
      let serialized = serialize();
      // Every payload here is a row the cached tail does not carry, so it is the
      // only local copy. Past the cap, refuse the NEWEST payloads (ids are kept in
      // first-touched order) and keep the oldest unacked ones durable. A refused
      // payload still lives in the in-memory pending save and its live retry.
      const refusedIds: string[] = [];
      if (serialized.length > MAX_THREAD_OUTBOX_UNITS) {
        const accepted = new Set(Object.keys(this.readOutboxRecord(id).messages));
        // New payloads go first, then replacements of already-durable rows.
        const candidates = [
          ...messageIds.filter(messageId => messages[messageId] && !accepted.has(messageId)).reverse(),
          ...messageIds.filter(messageId => messages[messageId] && accepted.has(messageId)).reverse(),
        ];
        let remainingLength = serialized.length;
        let remainingPayloadCount = Object.keys(messages).length;
        while (remainingLength > MAX_THREAD_OUTBOX_UNITS && candidates.length > 0) {
          const refused = candidates.shift()!;
          const payloadJson = JSON.stringify(messages[refused]);
          const entryUnits = payloadJson === undefined
            ? 0
            : JSON.stringify(refused).length + 1 + payloadJson.length + (remainingPayloadCount > 1 ? 1 : 0);
          delete messages[refused];
          if (remainingPayloadCount > 0) remainingPayloadCount--;
          refusedIds.push(refused);
          remainingLength -= entryUnits;
        }
        serialized = serialize();
        while (serialized.length > MAX_THREAD_OUTBOX_UNITS && candidates.length > 0) {
          const refused = candidates.shift()!;
          delete messages[refused];
          refusedIds.push(refused);
          serialized = serialize();
        }
      }
      if (refusedIds.length) this.lossNotice.payloadsRefused(id, refusedIds);
      // A pathological number of pending ids can also exceed the origin quota.
      // Retain the oldest unacked ids and make the loss of newer overflow loud.
      const droppedIds: string[] = [];
      if (serialized.length > MAX_THREAD_OUTBOX_UNITS && messageIds.length > 0) {
        let remainingLength = serialized.length;
        while (remainingLength > MAX_THREAD_OUTBOX_UNITS && messageIds.length > 0) {
          const dropped = messageIds.pop()!;
          let removedUnits = JSON.stringify(dropped).length + (messageIds.length > 0 ? 1 : 0);
          if (Object.hasOwn(messageVersions, dropped)) {
            const versionJson = JSON.stringify(messageVersions[dropped]);
            if (versionJson !== undefined) removedUnits += JSON.stringify(dropped).length + 1 + versionJson.length;
            delete messageVersions[dropped];
          }
          if (Object.hasOwn(messages, dropped)) {
            const msgJson = JSON.stringify(messages[dropped]);
            if (msgJson !== undefined) removedUnits += JSON.stringify(dropped).length + 1 + msgJson.length;
            delete messages[dropped];
          }
          droppedIds.push(dropped);
          remainingLength -= removedUnits;
        }
        serialized = serialize();
        while (serialized.length > MAX_THREAD_OUTBOX_UNITS && messageIds.length > 0) {
          const dropped = messageIds.pop()!;
          delete messageVersions[dropped];
          delete messages[dropped];
          droppedIds.push(dropped);
          serialized = serialize();
        }
      }
      if (serialized.length > MAX_THREAD_OUTBOX_UNITS && removedMessageIds.length > 0) {
        let remainingLength = serialized.length;
        while (remainingLength > MAX_THREAD_OUTBOX_UNITS && removedMessageIds.length > 0) {
          const dropped = removedMessageIds.pop()!;
          let removedUnits = JSON.stringify(dropped).length + (removedMessageIds.length > 0 ? 1 : 0);
          if (Object.hasOwn(removalVersions, dropped)) {
            const versionJson = JSON.stringify(removalVersions[dropped]);
            if (versionJson !== undefined) removedUnits += JSON.stringify(dropped).length + 1 + versionJson.length;
            delete removalVersions[dropped];
          }
          droppedIds.push(dropped);
          remainingLength -= removedUnits;
        }
        serialized = serialize();
        while (serialized.length > MAX_THREAD_OUTBOX_UNITS && removedMessageIds.length > 0) {
          const dropped = removedMessageIds.pop()!;
          delete removalVersions[dropped];
          droppedIds.push(dropped);
          serialized = serialize();
        }
      }
      if (droppedIds.length) this.lossNotice.idsDropped(id, droppedIds, 'overflow');
      if (serialized.length > MAX_THREAD_OUTBOX_UNITS) {
        console.warn(`[LocalStoragePersister] outbox exceeds cap for threadId=${ id }; durable replay is incomplete`);
        return;
      }
      this.setItemWithEviction(OUTBOX_KEY(id), serialized, id);
    } catch (error) {
      console.warn(`[LocalStoragePersister] outbox write failed for threadId=${ id }; relying on live retry`, error);
    }
  }

  private acknowledgeOutbox(
    id: ThreadId,
    messages: ReadonlyMap<string, string>,
    removals: ReadonlyMap<string, string>,
  ): void {
    const current = this.readOutboxRecord(id);
    const messageIds = new Set(current.messageIds);
    const removedMessageIds = new Set(current.removedMessageIds);
    const messageVersions = { ...current.messageVersions };
    const removalVersions = { ...current.removalVersions };
    const outboxMessages = { ...current.messages };
    for (const [messageId, sentVersion] of messages) {
      if (messageVersions[messageId] !== sentVersion) continue;
      messageIds.delete(messageId);
      delete messageVersions[messageId];
      delete outboxMessages[messageId];
    }
    for (const [messageId, sentVersion] of removals) {
      if (removalVersions[messageId] !== sentVersion) continue;
      removedMessageIds.delete(messageId);
      delete removalVersions[messageId];
    }
    if (messageIds.size === 0 && removedMessageIds.size === 0) {
      try { localStorage.removeItem(OUTBOX_KEY(id)); } catch {}
      return;
    }
    this.writeOutboxRecord(id, {
      messageIds: [...messageIds],
      removedMessageIds: [...removedMessageIds],
      messageVersions,
      removalVersions,
      messages: outboxMessages,
    });
  }

  /**
   * One-shot startup GC. Two jobs:
   *  1. Delete orphaned chat:thread:* blobs — eviction removes blobs and then
   *     rewrites the index best-effort, so a failed index write leaves blobs
   *     that nothing will ever load OR delete. They only accumulate.
   *  2. Enforce a total budget on the chat cache by evicting the least-recently-saved
   *     threads (index tail) BEFORE the quota fills, so the next write —
   *     e.g. the first message of a brand-new thread — has room. Deliberately
   *     leaves chat:tab:* pointers alone: they're ~50 bytes and History
   *     restore needs them to reconnect a reopened tab to its thread.
   */
  private gcOnce(): void {
    if (LocalStoragePersister._gcRan) return;
    LocalStoragePersister._gcRan = true;

    const index = this.readIndex();
    const known = new Set<string>(index.map(id => KEY(id)));
    const orphans: string[] = [];

    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('chat:thread:') && !known.has(k)) orphans.push(k);
    }
    // Collect first, remove after — removing while iterating shifts key indexes.
    for (const k of orphans) localStorage.removeItem(k);

    let total = 0;
    const sizes = new Map<ThreadId, number>();

    for (const id of index) {
      const v = localStorage.getItem(KEY(id));
      if (v) {
        sizes.set(id, v.length);
        total += v.length;
      }
    }

    let evicted = 0;

    if (total > CHAT_CACHE_BUDGET_UNITS) {
      const survivors = [...index];

      // Least-recently-saved threads live at the index tail; keep at least one.
      for (const evict of [...index].reverse()) {
        if (total <= CHAT_CACHE_BUDGET_UNITS || survivors.length <= 1) break;
        if (localStorage.getItem(OUTBOX_KEY(evict))) continue;
        const position = survivors.indexOf(evict);
        if (position < 0) continue;
        survivors.splice(position, 1);
        total -= sizes.get(evict) ?? 0;
        localStorage.removeItem(KEY(evict));
        evicted++;
      }
      try {
        localStorage.setItem(INDEX_KEY, JSON.stringify(survivors));
      } catch { /* best-effort — blobs are gone either way */ }
    }

    // Backfill History-row → thread links for every tab this renderer knows,
    // so conversations opened before the link existed stay reopenable.
    const links: { id: string; threadId: string }[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = k?.startsWith('chat:tab:') ? localStorage.getItem(k) : null;
      if (k && v) links.push({ id: k.slice('chat:tab:'.length), threadId: v });
    }
    linkHistoryThreads(links);

    if (orphans.length > 0 || evicted > 0) {
      console.warn(`[LocalStoragePersister] startup GC: removed ${ orphans.length } orphaned blob(s), evicted ${ evicted } old thread(s); chat cache now ${ total } units`);
    }
  }

  private static _gcRan = false;
}
