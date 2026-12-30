// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';

import type { LinkChannel, LinkEnvelope, PeerDeviceId } from '../MacLinkContract';

export const LINK_EXPIRED_ENVELOPE_TYPE = 'mac-link.expired';

interface OutgoingIdentity { channel: LinkChannel; seq: number }
interface IncomingIdentity { channel: LinkChannel; seq: number }
export interface DeliveredLinkEnvelope { envelope: LinkEnvelope; expired: boolean }
export interface ConsumedLinkEnvelope { id: string; channel: LinkChannel; seq: number; expired: boolean }
type JournalRecord =
  | { kind: 'outbox-put'; envelope: LinkEnvelope; expiresAt?: number }
  | { kind: 'outbox-attempt'; peerId: PeerDeviceId; channel: LinkChannel; seq: number; id: string }
  | { kind: 'outbox-ack'; peerId: PeerDeviceId; channel: LinkChannel; seq: number; id: string }
  | { kind: 'outbox-ack-through'; peerId: PeerDeviceId; channel: LinkChannel; seq: number; id: string }
  | { kind: 'outbox-consumed-through'; peerId: PeerDeviceId; channel: LinkChannel; seq: number }
  | { kind: 'outbox-drop'; peerId: PeerDeviceId; channel: LinkChannel; seq: number; id: string }
  | { kind: 'outbox-expire'; peerId: PeerDeviceId; channel: LinkChannel; seq: number; id: string }
  | { kind: 'outbox-expired-id'; peerId: PeerDeviceId; channel: LinkChannel; seq: number; id: string }
  | { kind: 'outbox-watermark'; peerId: PeerDeviceId; channel: LinkChannel; seq: number }
  | { kind: 'inbox-put'; envelope: LinkEnvelope }
  | { kind: 'inbox-consume'; peerId: PeerDeviceId; channel: LinkChannel; seq: number; id: string }
  | { kind: 'inbox-seen'; peerId: PeerDeviceId; id: string; channel: LinkChannel; seq: number }
  | { kind: 'peer-drop'; peerId: PeerDeviceId };

export interface LinkQueueResult { id: string; seq: number; newlyQueued: boolean }
export type InboxStoreResult = 'stored' | 'duplicate';

/**
 * Single append-only journal for both directional outbox and inbox state.
 * Each state-changing record is fsynced before the corresponding API resolves.
 * Snapshot compaction preserves all idempotency indexes and channel watermarks.
 */
export class LinkJournal {
  private readonly outbox = new Map<string, Map<number, LinkEnvelope>>();
  private readonly inbox = new Map<string, Map<number, LinkEnvelope>>();
  private readonly outgoingIds = new Map<string, OutgoingIdentity>();
  private readonly outgoingExpiredIds = new Set<string>();
  private readonly outgoingAttemptedIds = new Set<string>();
  private readonly outgoingExpiries = new Map<string, number>();
  private readonly outgoingSeqIds = new Map<string, Map<number, string>>();
  private readonly incomingIds = new Map<string, IncomingIdentity>();
  private readonly incomingSeqIds = new Map<string, Map<number, string>>();
  private readonly outgoingWatermarks = new Map<string, number>();
  private readonly outgoingConsumedWatermarks = new Map<string, number>();
  private readonly consumedWatermarks = new Map<string, number>();
  private handle: FileHandle | null = null;
  private serialized: Promise<unknown> = Promise.resolve();
  private bytesSinceCompaction = 0;
  private initialized = false;
  private compactionScheduled = false;
  private compactionSkippedAt = 0;
  private compactionTask: Promise<void> = Promise.resolve();

  constructor(
    private readonly journalPath: string,
    private readonly compactionThresholdBytes = 2 * 1024 * 1024,
  ) {}

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const directoryPath = path.dirname(this.journalPath);
    let parentDirectoryCreated = false;
    try { await fs.access(directoryPath) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      parentDirectoryCreated = true;
    }
    await fs.mkdir(directoryPath, { recursive: true, mode: 0o700 });
    await fs.chmod(directoryPath, 0o700);
    let contents = '';
    let journalCreated = false;
    try { contents = await fs.readFile(this.journalPath, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      journalCreated = true;
    }
    const lines = contents.split('\n');
    const lastNonEmptyLine = lines.reduce((last, line, index) => line ? index : last, -1);
    let validBytes = 0;
    let truncateAt: number | null = null;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!line) {
        validBytes += 1;
        continue;
      }
      try {
        this.apply(JSON.parse(line) as JournalRecord);
        validBytes += Buffer.byteLength(line) + 1;
      } catch (error) {
        if (index !== lastNonEmptyLine) throw new Error('Link journal contains a corrupt non-final record', { cause: error });
        truncateAt = validBytes;
      }
    }
    if (truncateAt !== null) await fs.truncate(this.journalPath, truncateAt);
    this.bytesSinceCompaction = truncateAt ?? Buffer.byteLength(contents);
    this.handle = await fs.open(this.journalPath, 'a', 0o600);
    await this.handle.chmod(0o600);
    if (journalCreated) await this.handle.sync();
    if (contents && !contents.endsWith('\n') && truncateAt === null) {
      await this.handle.writeFile('\n');
      await this.handle.sync();
      this.bytesSinceCompaction += 1;
    }
    if (journalCreated) await this.syncDirectory(directoryPath);
    if (parentDirectoryCreated) await this.syncDirectory(path.dirname(directoryPath));
    this.initialized = true;
  }

  async enqueue<TBody>(
    peerId: PeerDeviceId,
    channel: LinkChannel,
    id: string,
    create: (seq: number) => LinkEnvelope<TBody>,
    expiresAt?: number,
  ): Promise<LinkQueueResult> {
    return this.serialize(async() => {
      this.requireInitialized();
      const existing = this.outgoingIds.get(this.idKey(peerId, id));
      if (existing) {
        if (existing.channel !== channel) throw new Error('Envelope id was already used on another channel');
        return { id, seq: existing.seq, newlyQueued: false };
      }
      const key = this.channelKey(peerId, channel);
      const seq = (this.outgoingWatermarks.get(key) ?? 0) + 1;
      const envelope = create(seq);
      await this.append({ kind: 'outbox-put', envelope, ...(expiresAt === undefined ? {} : { expiresAt }) });
      return { id, seq, newlyQueued: true };
    });
  }

  pending(peerId: PeerDeviceId, channel?: LinkChannel): LinkEnvelope[] {
    const result: LinkEnvelope[] = [];
    for (const [key, entries] of this.outbox) {
      if (!key.startsWith(`${ peerId }\u0000`) || (channel && key !== this.channelKey(peerId, channel))) continue;
      result.push(...entries.values());
    }
    return result.sort((a, b) => a.channel.localeCompare(b.channel) || a.seq - b.seq);
  }

  expiresAt(peerId: PeerDeviceId, id: string): number | null {
    return this.outgoingExpiries.get(this.idKey(peerId, id)) ?? null;
  }

  outgoingIdentity(peerId: PeerDeviceId, id: string): (OutgoingIdentity & { expired: boolean }) | undefined {
    const identity = this.outgoingIds.get(this.idKey(peerId, id));
    return identity ? { ...identity, expired: this.outgoingExpiredIds.has(this.idKey(peerId, id)) } : undefined;
  }

  async markAttempted(peerId: PeerDeviceId, channel: LinkChannel, seq: number, id: string): Promise<void> {
    await this.serialize(async() => {
      this.requireInitialized();
      const key = this.idKey(peerId, id);
      const entry = this.outbox.get(this.channelKey(peerId, channel))?.get(seq);
      if (!entry || entry.id !== id || this.outgoingExpiredIds.has(key) || this.outgoingAttemptedIds.has(key)) return;
      await this.append({ kind: 'outbox-attempt', peerId, channel, seq, id });
    });
  }

  async markDeliveredThrough(peerId: PeerDeviceId, channel: LinkChannel, seq: number, id: string): Promise<DeliveredLinkEnvelope[]> {
    return this.serialize(async() => {
      const key = this.channelKey(peerId, channel);
      const identity = this.outgoingIds.get(this.idKey(peerId, id));
      if (!identity || identity.channel !== channel || identity.seq !== seq) return [];
      const entries = this.outbox.get(key);
      const delivered = [...(entries?.values() ?? [])]
        .filter(envelope => envelope.seq <= seq)
        .sort((a, b) => a.seq - b.seq)
        .map(envelope => ({ envelope, expired: this.outgoingExpiredIds.has(this.idKey(peerId, envelope.id)) }));
      if (!delivered.length) return [];
      await this.append({ kind: 'outbox-ack-through', peerId, channel, seq, id });
      return delivered;
    });
  }

  async markOutgoingConsumedThrough(peerId: PeerDeviceId, channel: LinkChannel, seq: number): Promise<ConsumedLinkEnvelope[]> {
    return this.serialize(async() => {
      const key = this.channelKey(peerId, channel);
      const current = this.outgoingConsumedWatermarks.get(key) ?? 0;
      const limit = Math.min(seq, this.outgoingWatermarks.get(key) ?? 0);
      if (!Number.isSafeInteger(limit) || limit <= current || !this.outgoingSeqIds.get(key)?.has(limit)) return [];
      const consumed: ConsumedLinkEnvelope[] = [];
      const seqIds = this.outgoingSeqIds.get(key)!;
      for (let next = current + 1; next <= limit; next++) {
        const id = seqIds.get(next);
        if (id) consumed.push({ id, channel, seq: next, expired: this.outgoingExpiredIds.has(this.idKey(peerId, id)) });
      }
      await this.append({ kind: 'outbox-consumed-through', peerId, channel, seq: limit });
      return consumed;
    });
  }

  consumedThrough(peerId: PeerDeviceId): Record<string, number> {
    const consumed: Record<string, number> = {};
    const prefix = `${ peerId }\u0000`;
    for (const [key, seq] of this.consumedWatermarks) {
      if (key.startsWith(prefix)) consumed[key.slice(prefix.length)] = seq;
    }
    return consumed;
  }

  storedAck(peerId: PeerDeviceId, channel: LinkChannel): { seq: number; id: string } | undefined {
    const key = this.channelKey(peerId, channel);
    const seqIds = this.incomingSeqIds.get(key);
    let seq = this.consumedWatermarks.get(key) ?? 0;
    while (seqIds?.has(seq + 1)) seq += 1;
    if (!seq) return undefined;
    const id = seqIds?.get(seq);
    return id ? { seq, id } : undefined;
  }

  async expire(peerId: PeerDeviceId, channel: LinkChannel, seq: number, id: string): Promise<{ envelope: LinkEnvelope; newlyExpired: boolean } | undefined> {
    return this.serialize(async() => {
      const entry = this.outbox.get(this.channelKey(peerId, channel))?.get(seq);
      if (!entry || entry.id !== id) return undefined;
      const newlyExpired = !this.outgoingExpiredIds.has(this.idKey(peerId, id));
      if (newlyExpired && this.outgoingAttemptedIds.has(this.idKey(peerId, id))) return undefined;
      if (newlyExpired) await this.append({ kind: 'outbox-expire', peerId, channel, seq, id });
      const envelope = this.outbox.get(this.channelKey(peerId, channel))?.get(seq);
      return envelope ? { envelope, newlyExpired } : undefined;
    });
  }

  async storeIncoming(envelope: LinkEnvelope): Promise<InboxStoreResult> {
    return this.serialize(async() => {
      this.requireInitialized();
      const key = this.channelKey(envelope.from, envelope.channel);
      const duplicate = this.incomingIds.get(this.idKey(envelope.from, envelope.id));
      if (duplicate) {
        if (duplicate.channel !== envelope.channel || duplicate.seq !== envelope.seq) throw new Error('Envelope id reused with different sequence');
        return 'duplicate';
      }
      const existing = this.inbox.get(key)?.get(envelope.seq);
      if (existing) {
        if (existing.id !== envelope.id) throw new Error('Sequence reused by a different envelope');
        return 'duplicate';
      }
      const priorIdAtSequence = this.incomingSeqIds.get(key)?.get(envelope.seq);
      if (priorIdAtSequence && priorIdAtSequence !== envelope.id) throw new Error('Sequence reused by a different envelope');
      const consumed = this.consumedWatermarks.get(key) ?? 0;
      if (envelope.seq <= consumed) {
        await this.append({ kind: 'inbox-seen', peerId: envelope.from, id: envelope.id, channel: envelope.channel, seq: envelope.seq });
        return 'duplicate';
      }
      await this.append({ kind: 'inbox-put', envelope });
      return 'stored';
    });
  }

  /** Returns only the next unconsumed sequence for a channel. */
  nextIncoming(peerId: PeerDeviceId, channel: LinkChannel): LinkEnvelope | undefined {
    const key = this.channelKey(peerId, channel);
    return this.inbox.get(key)?.get((this.consumedWatermarks.get(key) ?? 0) + 1);
  }

  async markConsumed(peerId: PeerDeviceId, channel: LinkChannel, seq: number, id: string): Promise<boolean> {
    return this.serialize(async() => {
      const key = this.channelKey(peerId, channel);
      const envelope = this.inbox.get(key)?.get(seq);
      if (!envelope || envelope.id !== id || seq !== (this.consumedWatermarks.get(key) ?? 0) + 1) return false;
      await this.append({ kind: 'inbox-consume', peerId, channel, seq, id });
      return true;
    });
  }

  storedThrough(peerId: PeerDeviceId): Record<string, number> {
    const stored: Record<string, number> = {};
    const prefix = `${ peerId }\u0000`;
    for (const [key, seqIds] of this.incomingSeqIds) {
      if (!key.startsWith(prefix)) continue;
      let highest = this.consumedWatermarks.get(key) ?? 0;
      while (seqIds.has(highest + 1)) highest += 1;
      stored[key.slice(prefix.length)] = highest;
    }
    for (const [key, consumed] of this.consumedWatermarks) {
      if (key.startsWith(prefix)) stored[key.slice(prefix.length)] = Math.max(stored[key.slice(prefix.length)] ?? 0, consumed);
    }
    return stored;
  }

  async dropPeer(peerId: PeerDeviceId): Promise<void> {
    await this.serialize(async() => {
      this.requireInitialized();
      await this.append({ kind: 'peer-drop', peerId });
    });
  }

  async countPending(peerId: PeerDeviceId, channel?: LinkChannel): Promise<number> {
    return this.pending(peerId, channel).filter(envelope => !this.outgoingExpiredIds.has(this.idKey(peerId, envelope.id))).length;
  }

  async close(): Promise<void> {
    await this.serialized;
    await this.compactionTask;
    await this.serialized;
    await this.handle?.close();
    this.handle = null;
    this.initialized = false;
  }

  private async append(record: JournalRecord): Promise<void> {
    const serialized = `${ JSON.stringify(record) }\n`;
    const handle = this.handle;
    if (!handle) throw new Error('Link journal is not initialized');
    await handle.writeFile(serialized);
    await handle.sync();
    this.bytesSinceCompaction += Buffer.byteLength(serialized);
    this.apply(record);
    if (this.bytesSinceCompaction >= this.compactionThresholdBytes && this.bytesSinceCompaction >= this.compactionSkippedAt + this.compactionThresholdBytes) {
      this.scheduleCompaction();
    }
  }

  private scheduleCompaction(): void {
    if (this.compactionScheduled) return;
    this.compactionScheduled = true;
    this.compactionTask = new Promise(resolve => {
      setImmediate(() => {
        this.compactionScheduled = false;
        void this.serialize(async() => {
          if (this.handle && this.bytesSinceCompaction >= this.compactionThresholdBytes) await this.compact();
        }).catch(() => undefined).finally(() => resolve());
      });
    });
  }

  private async compact(): Promise<void> {
    const snapshot: JournalRecord[] = [];
    for (const [key, seq] of this.outgoingWatermarks) {
      const [peerId, channel] = this.splitChannelKey(key);
      snapshot.push({ kind: 'outbox-watermark', peerId, channel, seq });
    }
    for (const [peerIdAndId, identity] of this.outgoingIds) {
      const { peerId, id } = this.splitIdKey(peerIdAndId);
      snapshot.push({ kind: 'outbox-watermark', peerId, channel: identity.channel, seq: identity.seq });
      // Acks can have removed the envelope; an empty outbox-drop entry preserves idempotency.
      snapshot.push({ kind: 'outbox-drop', peerId, channel: identity.channel, seq: identity.seq, id });
      if (this.outgoingAttemptedIds.has(peerIdAndId)) {
        snapshot.push({ kind: 'outbox-attempt', peerId, channel: identity.channel, seq: identity.seq, id });
      }
      if (this.outgoingExpiredIds.has(peerIdAndId)) {
        snapshot.push({ kind: 'outbox-expired-id', peerId, channel: identity.channel, seq: identity.seq, id });
      }
    }
    for (const [key, seq] of this.outgoingConsumedWatermarks) {
      const [peerId, channel] = this.splitChannelKey(key);
      snapshot.push({ kind: 'outbox-consumed-through', peerId, channel, seq });
    }
    for (const entries of this.outbox.values()) {
      for (const envelope of entries.values()) {
        const expiresAt = this.expiresAt(envelope.to, envelope.id);
        snapshot.push({ kind: 'outbox-put', envelope, ...(expiresAt === null ? {} : { expiresAt }) });
        if (this.outgoingExpiredIds.has(this.idKey(envelope.to, envelope.id))) {
          snapshot.push({ kind: 'outbox-expire', peerId: envelope.to, channel: envelope.channel, seq: envelope.seq, id: envelope.id });
        }
      }
    }
    for (const [peerIdAndId, identity] of this.incomingIds) {
      const { peerId, id } = this.splitIdKey(peerIdAndId);
      snapshot.push({ kind: 'inbox-seen', peerId, id, channel: identity.channel, seq: identity.seq });
    }
    for (const [key, seq] of this.consumedWatermarks) {
      const [peerId, channel] = this.splitChannelKey(key);
      // Replay consume records need the envelope id; a watermark can be advanced without retaining bodies.
      snapshot.push({ kind: 'inbox-consume', peerId, channel, seq, id: this.incomingSeqIds.get(key)?.get(seq) ?? '' });
    }
    for (const entries of this.inbox.values()) for (const envelope of entries.values()) snapshot.push({ kind: 'inbox-put', envelope });

    const snapshotBytes = snapshot.reduce((size, record) => size + Buffer.byteLength(JSON.stringify(record)) + 1, 0);
    if (snapshotBytes >= this.bytesSinceCompaction * 0.8) {
      this.compactionSkippedAt = this.bytesSinceCompaction;
      return;
    }
    const temporaryPath = `${ this.journalPath }.compact`;
    const temporary = await fs.open(temporaryPath, 'w', 0o600);
    try {
      await temporary.writeFile(snapshot.map(record => `${ JSON.stringify(record) }\n`).join(''));
      await temporary.sync();
    } finally { await temporary.close() }
    await this.handle?.close();
    await fs.rename(temporaryPath, this.journalPath);
    await this.syncDirectory(path.dirname(this.journalPath));
    this.handle = await fs.open(this.journalPath, 'a', 0o600);
    this.bytesSinceCompaction = snapshotBytes;
  }

  private apply(record: JournalRecord): void {
    if (record.kind === 'outbox-put') {
      const envelope = record.envelope;
      const key = this.channelKey(envelope.to, envelope.channel);
      const entries = this.outbox.get(key) ?? new Map<number, LinkEnvelope>();
      entries.set(envelope.seq, envelope);
      this.outbox.set(key, entries);
      this.outgoingIds.set(this.idKey(envelope.to, envelope.id), { channel: envelope.channel, seq: envelope.seq });
      const seqIds = this.outgoingSeqIds.get(key) ?? new Map<number, string>();
      seqIds.set(envelope.seq, envelope.id);
      this.outgoingSeqIds.set(key, seqIds);
      if (record.expiresAt !== undefined) this.outgoingExpiries.set(this.idKey(envelope.to, envelope.id), record.expiresAt);
      this.outgoingWatermarks.set(key, Math.max(this.outgoingWatermarks.get(key) ?? 0, envelope.seq));
      return;
    }
    if (record.kind === 'outbox-watermark') {
      const key = this.channelKey(record.peerId, record.channel);
      this.outgoingWatermarks.set(key, Math.max(this.outgoingWatermarks.get(key) ?? 0, record.seq));
      return;
    }
    if (record.kind === 'outbox-attempt') {
      this.outgoingAttemptedIds.add(this.idKey(record.peerId, record.id));
      return;
    }
    if (record.kind === 'outbox-consumed-through') {
      const key = this.channelKey(record.peerId, record.channel);
      this.outgoingConsumedWatermarks.set(key, Math.max(this.outgoingConsumedWatermarks.get(key) ?? 0, record.seq));
      return;
    }
    if (record.kind === 'outbox-ack-through') {
      const entries = this.outbox.get(this.channelKey(record.peerId, record.channel));
      for (const seq of [...(entries?.keys() ?? [])]) if (seq <= record.seq) entries?.delete(seq);
      return;
    }
    if (record.kind === 'outbox-expire') {
      const key = this.channelKey(record.peerId, record.channel);
      const entry = this.outbox.get(key)?.get(record.seq);
      if (entry?.id === record.id) this.outbox.get(key)?.set(record.seq, { ...entry, type: LINK_EXPIRED_ENVELOPE_TYPE, body: null });
      this.outgoingExpiredIds.add(this.idKey(record.peerId, record.id));
      return;
    }
    if (record.kind === 'outbox-expired-id') {
      this.outgoingExpiredIds.add(this.idKey(record.peerId, record.id));
      return;
    }
    if (record.kind === 'outbox-ack' || record.kind === 'outbox-drop') {
      this.outbox.get(this.channelKey(record.peerId, record.channel))?.delete(record.seq);
      if (record.kind === 'outbox-drop') {
        this.outgoingIds.set(this.idKey(record.peerId, record.id), { channel: record.channel, seq: record.seq });
        const key = this.channelKey(record.peerId, record.channel);
        const seqIds = this.outgoingSeqIds.get(key) ?? new Map<number, string>();
        seqIds.set(record.seq, record.id);
        this.outgoingSeqIds.set(key, seqIds);
      }
      return;
    }
    if (record.kind === 'inbox-seen') {
      this.rememberIncoming(record.peerId, record.id, record.channel, record.seq);
      return;
    }
    if (record.kind === 'inbox-put') {
      const envelope = record.envelope;
      const key = this.channelKey(envelope.from, envelope.channel);
      const entries = this.inbox.get(key) ?? new Map<number, LinkEnvelope>();
      entries.set(envelope.seq, envelope);
      this.inbox.set(key, entries);
      this.rememberIncoming(envelope.from, envelope.id, envelope.channel, envelope.seq);
      return;
    }
    if (record.kind === 'inbox-consume') {
      const key = this.channelKey(record.peerId, record.channel);
      this.inbox.get(key)?.delete(record.seq);
      this.consumedWatermarks.set(key, Math.max(this.consumedWatermarks.get(key) ?? 0, record.seq));
      return;
    }
    const peerPrefix = `${ record.peerId }\u0000`;
    for (const key of [...this.outbox.keys()]) if (key.startsWith(peerPrefix)) this.outbox.delete(key);
    for (const key of [...this.inbox.keys()]) if (key.startsWith(peerPrefix)) this.inbox.delete(key);
    for (const key of [...this.outgoingWatermarks.keys()]) if (key.startsWith(peerPrefix)) this.outgoingWatermarks.delete(key);
    for (const key of [...this.outgoingConsumedWatermarks.keys()]) if (key.startsWith(peerPrefix)) this.outgoingConsumedWatermarks.delete(key);
    for (const key of [...this.outgoingSeqIds.keys()]) if (key.startsWith(peerPrefix)) this.outgoingSeqIds.delete(key);
    for (const key of [...this.consumedWatermarks.keys()]) if (key.startsWith(peerPrefix)) this.consumedWatermarks.delete(key);
    for (const key of [...this.incomingSeqIds.keys()]) if (key.startsWith(peerPrefix)) this.incomingSeqIds.delete(key);
    for (const key of [...this.outgoingIds.keys()]) if (key.startsWith(peerPrefix)) this.outgoingIds.delete(key);
    for (const key of [...this.outgoingExpiredIds]) if (key.startsWith(peerPrefix)) this.outgoingExpiredIds.delete(key);
    for (const key of [...this.outgoingAttemptedIds]) if (key.startsWith(peerPrefix)) this.outgoingAttemptedIds.delete(key);
    for (const key of [...this.outgoingExpiries.keys()]) if (key.startsWith(peerPrefix)) this.outgoingExpiries.delete(key);
    for (const key of [...this.incomingIds.keys()]) if (key.startsWith(peerPrefix)) this.incomingIds.delete(key);
  }

  private rememberIncoming(peerId: PeerDeviceId, id: string, channel: LinkChannel, seq: number): void {
    this.incomingIds.set(this.idKey(peerId, id), { channel, seq });
    const key = this.channelKey(peerId, channel);
    const sequences = this.incomingSeqIds.get(key) ?? new Map<number, string>();
    sequences.set(seq, id);
    this.incomingSeqIds.set(key, sequences);
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.serialized.then(operation, operation);
    this.serialized = result.then(() => undefined, () => undefined);
    return result;
  }

  private requireInitialized(): void {
    if (!this.initialized) throw new Error('Link journal is not initialized');
  }

  private async syncDirectory(directoryPath: string): Promise<void> {
    try {
      const directory = await fs.open(directoryPath, 'r');
      try { await directory.sync() } finally { await directory.close() }
    } catch { /* Some filesystems do not permit fsync on a directory handle. */ }
  }

  private channelKey(peerId: PeerDeviceId, channel: LinkChannel): string { return `${ peerId }\u0000${ channel }` }
  private idKey(peerId: PeerDeviceId, id: string): string { return `${ peerId }\u0000${ id }` }
  private splitChannelKey(key: string): [PeerDeviceId, LinkChannel] {
    const index = key.indexOf('\u0000');
    return [key.slice(0, index), key.slice(index + 1) as LinkChannel];
  }
  private splitIdKey(key: string): { peerId: PeerDeviceId; id: string } {
    const index = key.indexOf('\u0000');
    return { peerId: key.slice(0, index), id: key.slice(index + 1) };
  }
}
