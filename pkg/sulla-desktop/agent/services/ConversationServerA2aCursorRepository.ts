// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { A2aVisibleDmThreadFactory, type ConversationServerA2aLocalThreadAllocator } from './A2aVisibleDmThread';

export interface ConversationServerA2aCursorSettings {
  get(property: string, defaultValue?: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast?: string): Promise<void>;
  delete(property: string): Promise<void>;
  getByPattern?(pattern: string): Promise<Record<string, unknown>>;
}

export interface ConversationServerA2aThreadParticipant {
  threadRootId: string;
  registrationId: string;
  localAgentId: string;
  localThreadId: string;
}

export interface ConversationServerA2aSkipRecord {
  messageId: string;
  seq: number;
  reason: string;
  recordedAt: string;
}

const CURSOR_PREFIX = 'conversationServersA2aCursor';
const DEDUPE_PREFIX = 'conversationServersA2aDedupe';
const THREAD_PREFIX = 'conversationServersA2aThread';
const SKIP_PREFIX = 'conversationServersA2aSkipped';
const DEFAULT_MAX_PROCESSED_IDS = 2048;
const DEFAULT_MAX_SKIPPED_MESSAGES = 256;
const DEFAULT_MAX_THREAD_ROOTS_PER_CHANNEL = 512;

/** Persists only the highest durably handled Cloud sequence for each channel. */
export class ConversationServerA2aCursorRepository {
  constructor(private readonly settings: ConversationServerA2aCursorSettings = SullaSettingsModel) {}

  async load(serverId: string, channelId: string): Promise<number | null> {
    const raw = await this.settings.get(this.key(serverId, channelId), null);
    if (raw === null || raw === undefined) return null;
    const value = typeof raw === 'string' ? Number(raw) : raw;
    if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error('Invalid persisted A2A sequence cursor');
    return Number(value);
  }

  async initialize(serverId: string, channelId: string, latestSeq: number): Promise<number> {
    this.assertSeq(latestSeq);
    const current = await this.load(serverId, channelId);
    if (current !== null) return current;
    await this.settings.set(this.key(serverId, channelId), latestSeq, 'number');
    return latestSeq;
  }

  async advance(serverId: string, channelId: string, seq: number): Promise<number> {
    this.assertSeq(seq);
    const current = await this.load(serverId, channelId);
    if (current === null) throw new Error('A2A cursor must be initialized before it is advanced');
    const next = Math.max(current, seq);
    await this.settings.set(this.key(serverId, channelId), next, 'number');
    return next;
  }

  private key(serverId: string, channelId: string): string {
    if (!serverId || !channelId) throw new Error('A2A cursor requires server and channel ids');
    return `${ CURSOR_PREFIX }:${ encodeURIComponent(serverId) }:${ encodeURIComponent(channelId) }`;
  }

  private assertSeq(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid A2A sequence cursor');
  }
}

/** Keeps the bounded Cloud-id idempotency window separately from sequence progress. */
export class ConversationServerA2aDedupeRepository {
  constructor(
    private readonly settings: ConversationServerA2aCursorSettings = SullaSettingsModel,
    private readonly maxProcessedIds = DEFAULT_MAX_PROCESSED_IDS,
  ) {}

  async has(serverId: string, channelId: string, messageId: string): Promise<boolean> {
    if (!messageId) return false;
    return (await this.load(serverId, channelId)).includes(messageId);
  }

  async remember(serverId: string, channelId: string, messageId: string): Promise<void> {
    if (!messageId) return;
    const ids = await this.load(serverId, channelId);
    const next = [...ids.filter(id => id !== messageId), messageId].slice(-this.limit());
    await this.settings.set(this.key(serverId, channelId), next, 'json');
  }

  private async load(serverId: string, channelId: string): Promise<string[]> {
    const raw = await this.settings.get(this.key(serverId, channelId), []);
    let value: unknown = raw;
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { throw new Error('Invalid persisted A2A dedupe window'); }
    }
    if (!Array.isArray(value)) throw new Error('Invalid persisted A2A dedupe window');
    return value.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(-this.limit());
  }

  private key(serverId: string, channelId: string): string {
    if (!serverId || !channelId) throw new Error('A2A dedupe window requires server and channel ids');
    return `${ DEDUPE_PREFIX }:${ encodeURIComponent(serverId) }:${ encodeURIComponent(channelId) }`;
  }

  private limit(): number { return Math.max(1, Math.floor(this.maxProcessedIds)); }
}

interface ConversationServerA2aThreadState {
  participants: ConversationServerA2aThreadParticipant[];
  localThreadIds: Record<string, string>;
}

/** Persists one local thread per Cloud root/local agent with a bounded per-channel LRU. */
export class ConversationServerA2aThreadLedgerRepository {
  private readonly writeQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly settings: ConversationServerA2aCursorSettings = SullaSettingsModel,
    createThreadId: () => string = randomUUID,
    private readonly maxThreadRootsPerChannel = DEFAULT_MAX_THREAD_ROOTS_PER_CHANNEL,
    /** New Agent DM roots go to a thread the human can see; channel roots keep a fresh thread each. */
    private readonly threadAllocator: ConversationServerA2aLocalThreadAllocator = A2aVisibleDmThreadFactory.allocator(settings, createThreadId),
  ) {}

  /** Startup recovery: lists DM threads whose History announcement failed before the last exit. */
  async resumePendingThreadAnnouncements(): Promise<void> {
    await this.threadAllocator.resumePending?.();
  }

  async getOrCreateLocalThreadId(serverId: string, channelId: string, threadRootId: string, localAgentId: string): Promise<string> {
    this.assertThreadKey(serverId, channelId, threadRootId, localAgentId);
    return this.withLock(this.channelLockKey(serverId, channelId), async() => {
      const state = await this.load(serverId, channelId, threadRootId);
      const existing = state.localThreadIds[localAgentId];
      const localThreadId = existing ?? await this.threadAllocator.allocate(serverId, channelId, threadRootId, localAgentId);
      if (!localThreadId) throw new Error('A2A local thread id generator returned an empty id');
      if (!existing) {
        state.localThreadIds[localAgentId] = localThreadId;
        await this.write(serverId, channelId, threadRootId, state);
      }
      await this.touchRoot(serverId, channelId, threadRootId);
      return localThreadId;
    });
  }

  async getLocalThreadId(serverId: string, channelId: string, threadRootId: string, localAgentId: string): Promise<string | undefined> {
    this.assertThreadKey(serverId, channelId, threadRootId, localAgentId);
    return this.withLock(this.channelLockKey(serverId, channelId), async() => {
      const state = await this.load(serverId, channelId, threadRootId);
      return state.localThreadIds[localAgentId];
    });
  }

  /** Seeds a sender's existing chat thread before its first Cloud post is observed as an echo. */
  async bindLocalThreadId(serverId: string, channelId: string, threadRootId: string, localAgentId: string, localThreadId: string): Promise<string> {
    this.assertThreadKey(serverId, channelId, threadRootId, localAgentId);
    if (!localThreadId) throw new Error('A2A local thread id is required');
    return this.withLock(this.channelLockKey(serverId, channelId), () =>
      this.bindLocalThreadIdSerialized(serverId, channelId, threadRootId, localAgentId, localThreadId));
  }

  /** Holds the channel ledger lock across a root send so an echo catch-up cannot mint a competing local thread. */
  async withLocalThreadBinding<T>(
    serverId: string,
    channelId: string,
    operation: (bindLocalThreadId: (threadRootId: string, localAgentId: string, localThreadId: string) => Promise<string>) => Promise<T>,
  ): Promise<T> {
    return this.withLock(this.channelLockKey(serverId, channelId), () => operation((threadRootId, localAgentId, localThreadId) => {
      this.assertThreadKey(serverId, channelId, threadRootId, localAgentId);
      if (!localThreadId) throw new Error('A2A local thread id is required');
      return this.bindLocalThreadIdSerialized(serverId, channelId, threadRootId, localAgentId, localThreadId);
    }));
  }

  private async bindLocalThreadIdSerialized(serverId: string, channelId: string, threadRootId: string, localAgentId: string, localThreadId: string): Promise<string> {
    const state = await this.load(serverId, channelId, threadRootId);
    const existing = state.localThreadIds[localAgentId];
    if (existing) {
      await this.touchRoot(serverId, channelId, threadRootId);
      return existing;
    }
    state.localThreadIds[localAgentId] = localThreadId;
    await this.write(serverId, channelId, threadRootId, state);
    await this.touchRoot(serverId, channelId, threadRootId);
    return localThreadId;
  }

  async rememberLocalThreadParticipant(
    serverId: string,
    channelId: string,
    participant: ConversationServerA2aThreadParticipant,
  ): Promise<void> {
    this.assertThreadKey(serverId, channelId, participant.threadRootId, participant.localAgentId);
    if (!participant.registrationId || !participant.localThreadId) {
      throw new Error('A2A thread participation requires a registration and local thread id');
    }
    await this.withLock(this.channelLockKey(serverId, channelId), async() => {
      const state = await this.load(serverId, channelId, participant.threadRootId);
      const existingThreadId = state.localThreadIds[participant.localAgentId];
      if (existingThreadId && existingThreadId !== participant.localThreadId) {
        throw new Error('A2A thread ledger cannot rebind a Cloud conversation to another local thread');
      }
      state.localThreadIds[participant.localAgentId] = participant.localThreadId;
      const participants = state.participants.filter(item => item.registrationId !== participant.registrationId || item.localAgentId !== participant.localAgentId);
      participants.push({ ...participant });
      await this.write(serverId, channelId, participant.threadRootId, { ...state, participants });
      await this.touchRoot(serverId, channelId, participant.threadRootId);
    });
  }

  async localThreadParticipants(serverId: string, channelId: string, threadRootId: string): Promise<ConversationServerA2aThreadParticipant[]> {
    return this.withLock(this.channelLockKey(serverId, channelId), async() => {
      const state = await this.load(serverId, channelId, threadRootId);
      if (state.participants.length || Object.keys(state.localThreadIds).length) await this.touchRoot(serverId, channelId, threadRootId);
      return state.participants.map(item => ({ ...item }));
    });
  }

  private async load(serverId: string, channelId: string, threadRootId: string): Promise<ConversationServerA2aThreadState> {
    const raw = await this.settings.get(this.key(serverId, channelId, threadRootId), null);
    if (raw === null || raw === undefined) return { participants: [], localThreadIds: {} };
    let value: unknown = raw;
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { throw new Error('Invalid persisted A2A thread ledger'); }
    }
    if (!value || typeof value !== 'object') throw new Error('Invalid persisted A2A thread ledger');
    const row = value as Record<string, unknown>;
    const localThreadIds = row.localThreadIds && typeof row.localThreadIds === 'object' && !Array.isArray(row.localThreadIds)
      ? Object.fromEntries(Object.entries(row.localThreadIds as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1]))
      : {};
    const participants = Array.isArray(row.participants) ? row.participants.filter((item): item is ConversationServerA2aThreadParticipant => {
      if (!item || typeof item !== 'object') return false;
      const participant = item as Record<string, unknown>;
      return typeof participant.threadRootId === 'string' && typeof participant.registrationId === 'string'
        && typeof participant.localAgentId === 'string' && typeof participant.localThreadId === 'string';
    }).map(item => ({ ...item })) : [];
    return { participants, localThreadIds };
  }

  private async write(serverId: string, channelId: string, threadRootId: string, state: ConversationServerA2aThreadState): Promise<void> {
    await this.settings.set(this.key(serverId, channelId, threadRootId), state, 'json');
  }

  private async touchRoot(serverId: string, channelId: string, threadRootId: string): Promise<void> {
    const indexKey = this.indexKey(serverId, channelId);
    const raw = await this.settings.get(indexKey, null);
    let value: unknown = raw;
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { throw new Error('Invalid persisted A2A thread LRU'); }
    }
    let roots: string[];
    if (value === null || value === undefined) roots = await this.loadExistingThreadRoots(serverId, channelId);
    else if (Array.isArray(value)) roots = value.filter((root): root is string => typeof root === 'string' && !!root);
    else throw new Error('Invalid persisted A2A thread LRU');
    const limit = this.threadRootLimit();
    const recentRoots = [...roots.filter(root => root !== threadRootId), threadRootId].slice(-limit);
    const retained = new Set(recentRoots);
    for (const oldRoot of roots) {
      if (!retained.has(oldRoot)) await this.settings.delete(this.key(serverId, channelId, oldRoot));
    }
    await this.settings.set(indexKey, recentRoots, 'json');
  }

  private async loadExistingThreadRoots(serverId: string, channelId: string): Promise<string[]> {
    if (!this.settings.getByPattern) return [];
    const prefix = `${ THREAD_PREFIX }:${ encodeURIComponent(serverId) }:${ encodeURIComponent(channelId) }:`;
    const existing = await this.settings.getByPattern(`${ prefix }*`);
    return Object.keys(existing).filter(key => key.startsWith(prefix)).map(key => {
      try { return decodeURIComponent(key.slice(prefix.length)); } catch { return ''; }
    }).filter(Boolean);
  }

  private threadRootLimit(): number { return Math.max(1, Math.floor(this.maxThreadRootsPerChannel)); }

  private indexKey(serverId: string, channelId: string): string {
    if (!serverId || !channelId) throw new Error('A2A thread ledger index requires server and channel ids');
    return `${ THREAD_PREFIX }:index:${ encodeURIComponent(serverId) }:${ encodeURIComponent(channelId) }`;
  }

  private channelLockKey(serverId: string, channelId: string): string {
    if (!serverId || !channelId) throw new Error('A2A thread ledger lock requires server and channel ids');
    return `${ THREAD_PREFIX }:lock:${ encodeURIComponent(serverId) }:${ encodeURIComponent(channelId) }`;
  }

  private key(serverId: string, channelId: string, threadRootId: string): string {
    if (!serverId || !channelId || !threadRootId) throw new Error('A2A thread ledger requires server, channel, and thread root ids');
    return `${ THREAD_PREFIX }:${ encodeURIComponent(serverId) }:${ encodeURIComponent(channelId) }:${ encodeURIComponent(threadRootId) }`;
  }

  private assertThreadKey(serverId: string, channelId: string, threadRootId: string, localAgentId: string): void {
    if (!serverId || !channelId || !threadRootId || !localAgentId) throw new Error('A2A thread mapping requires server, channel, root, and local agent ids');
  }

  /** One shared main-process repository serializes per-channel LRU and read/modify/write across listener and sender wiring. */
  private async withLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.writeQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.catch(() => undefined).then(() => turn);
    this.writeQueues.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await action();
    } finally {
      release();
      if (this.writeQueues.get(key) === tail) this.writeQueues.delete(key);
    }
  }
}

/** Bounded durable dead-letter ledger; listener writes are serialized per channel. */
export class ConversationServerA2aSkipLedgerRepository {
  constructor(
    private readonly settings: ConversationServerA2aCursorSettings = SullaSettingsModel,
    private readonly maxSkippedMessages = DEFAULT_MAX_SKIPPED_MESSAGES,
  ) {}

  async record(serverId: string, channelId: string, record: ConversationServerA2aSkipRecord): Promise<void> {
    if (!record.messageId || !Number.isSafeInteger(record.seq) || record.seq < 0 || !record.reason) {
      throw new Error('Invalid A2A skip ledger record');
    }
    const records = await this.load(serverId, channelId);
    const next = [...records.filter(item => item.messageId !== record.messageId), { ...record }].slice(-this.limit());
    await this.settings.set(this.key(serverId, channelId), next, 'json');
  }

  async list(serverId: string, channelId: string): Promise<ConversationServerA2aSkipRecord[]> {
    return (await this.load(serverId, channelId)).map(item => ({ ...item }));
  }

  private async load(serverId: string, channelId: string): Promise<ConversationServerA2aSkipRecord[]> {
    const raw = await this.settings.get(this.key(serverId, channelId), []);
    let value: unknown = raw;
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { throw new Error('Invalid persisted A2A skip ledger'); }
    }
    if (!Array.isArray(value)) throw new Error('Invalid persisted A2A skip ledger');
    return value.filter((item): item is ConversationServerA2aSkipRecord => {
      if (!item || typeof item !== 'object') return false;
      const record = item as Record<string, unknown>;
      return typeof record.messageId === 'string' && Number.isSafeInteger(record.seq)
        && typeof record.reason === 'string' && typeof record.recordedAt === 'string';
    }).slice(-this.limit());
  }

  private key(serverId: string, channelId: string): string {
    if (!serverId || !channelId) throw new Error('A2A skip ledger requires server and channel ids');
    return `${ SKIP_PREFIX }:${ encodeURIComponent(serverId) }:${ encodeURIComponent(channelId) }`;
  }

  private limit(): number { return Math.max(1, Math.floor(this.maxSkippedMessages)); }
}
