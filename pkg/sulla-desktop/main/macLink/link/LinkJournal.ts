// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs, { type FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { LinkChannel, LinkEnvelope, PeerDeviceId } from '../MacLinkContract';

export const LINK_EXPIRED_ENVELOPE_TYPE = 'mac-link.expired';
export const LINK_REJECTED_ENVELOPE_TYPE = 'mac-link.rejected';

interface OutgoingIdentity { channel: LinkChannel; seq: number; epoch: string; urgent: boolean }
interface IncomingIdentity { channel: LinkChannel; seq: number; epoch: string; urgent: boolean; expired: boolean; senderIncarnation: string }
interface OutgoingResetEntry { envelope: LinkEnvelope; expiresAt?: number }
interface OutgoingIncarnationState { incarnation: string; resetOutgoing: boolean; pending?: OutgoingResetEntry[] }
export interface DeliveredLinkEnvelope { envelope: LinkEnvelope; expired: boolean }
export interface ConsumedLinkEnvelope { id: string; channel: LinkChannel; seq: number; expired: boolean }
export interface DeadLetterLinkEnvelope { seq: number; error: string }
export interface IncomingLinkStatus { channel: LinkChannel; seq: number; epoch: string; urgent: boolean; consumed: boolean; deadLetter?: string }
type JournalRecord =
  | { kind: 'journal-incarnation'; id: string }
  | { kind: 'peer-incarnation'; peerId: PeerDeviceId; incarnation: string; outgoing?: OutgoingIncarnationState }
  | { kind: 'outbox-put'; envelope: LinkEnvelope; expiresAt?: number }
  | { kind: 'outbox-attempt'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string }
  | { kind: 'outbox-ack'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string }
  | { kind: 'outbox-ack-through'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string }
  | { kind: 'outbox-consumed-through'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number }
  | { kind: 'outbox-dead-letter'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string; error: string }
  | { kind: 'outbox-drop'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string }
  | { kind: 'outbox-expire'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string }
  | { kind: 'outbox-expired-id'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string }
  | { kind: 'outbox-id'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string }
  | { kind: 'outbox-watermark'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number }
  | { kind: 'inbox-put'; envelope: LinkEnvelope; senderIncarnation?: string }
  | { kind: 'inbox-consume'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string; senderIncarnation?: string }
  | { kind: 'inbox-dead-letter'; peerId: PeerDeviceId; epoch: string; channel: LinkChannel; urgent: boolean; seq: number; id: string; error: string; senderIncarnation?: string }
  | { kind: 'inbox-seen'; peerId: PeerDeviceId; epoch: string; id: string; channel: LinkChannel; urgent: boolean; seq: number; expired?: boolean; senderIncarnation?: string }
  | { kind: 'peer-epoch-drop'; peerId: PeerDeviceId; epoch: string }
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
  private readonly outgoingDeadLetterIds = new Set<string>();
  private readonly outgoingDeadLetterErrors = new Map<string, string>();
  private readonly outgoingExpiries = new Map<string, number>();
  private readonly outgoingSeqIds = new Map<string, Map<number, string>>();
  private readonly incomingIds = new Map<string, IncomingIdentity>();
  private readonly incomingSeqIds = new Map<string, Map<number, string>>();
  private readonly peerIncarnations = new Map<PeerDeviceId, string>();
  private readonly outgoingPeerIncarnations = new Map<PeerDeviceId, string>();
  private readonly legacyOutgoingResetPeers = new Set<PeerDeviceId>();
  private readonly incomingDeadLetterIds = new Set<string>();
  private readonly incomingDeadLetterErrors = new Map<string, string>();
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
  private incarnation?: string;

  constructor(
    private readonly journalPath: string,
    private readonly compactionThresholdBytes = 2 * 1024 * 1024,
  ) {}

  get incarnationId(): string {
    if (!this.incarnation) throw new Error('Link journal is not initialized');
    return this.incarnation;
  }

  peerIncarnation(peerId: PeerDeviceId): string | undefined { return this.peerIncarnations.get(peerId) }

  async observePeerIncarnation(peerId: PeerDeviceId, incarnation: string): Promise<boolean> {
    if (!incarnation || incarnation.length > 256) return false;
    return this.serialize(async() => {
      this.requireInitialized();
      const previous = this.peerIncarnations.get(peerId);
      const outgoingIncarnation = this.outgoingPeerIncarnations.get(peerId);
      if (previous === incarnation && outgoingIncarnation === incarnation) return false;
      const resetOutgoing = !!previous && (previous !== incarnation || outgoingIncarnation !== incarnation);
      // Keep the peer transition and its resequenced backlog in one fsynced record.
      await this.append({
        kind: 'peer-incarnation', peerId, incarnation,
        outgoing: {
          incarnation,
          resetOutgoing,
          ...(resetOutgoing ? { pending: this.pendingOutgoingAfterReset(peerId) } : {}),
        },
      });
      return true;
    });
  }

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
    for (const line of contents.split('\n')) {
      if (!line) continue;
      try {
        const record = JSON.parse(line) as JournalRecord;
        if (record.kind === 'journal-incarnation' && typeof record.id === 'string' && record.id) {
          this.incarnation = record.id;
          break;
        }
      } catch { /* The main replay below owns corruption handling. */ }
    }
    this.incarnation ??= randomUUID();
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
    if (!contents.split('\n').some(line => {
      try { return (JSON.parse(line) as JournalRecord).kind === 'journal-incarnation' } catch { return false }
    })) await this.append({ kind: 'journal-incarnation', id: this.incarnationId });
    for (const peerId of this.legacyOutgoingResetPeers) {
      const incarnation = this.peerIncarnations.get(peerId);
      if (!incarnation) continue;
      await this.append({
        kind: 'peer-incarnation', peerId, incarnation,
        outgoing: { incarnation, resetOutgoing: true, pending: this.pendingOutgoingAfterReset(peerId) },
      });
    }
    this.legacyOutgoingResetPeers.clear();
  }

  static resumeKey(channel: LinkChannel, epoch: string, urgent = false, senderIncarnation = ''): string {
    return JSON.stringify([epoch, senderIncarnation, urgent, channel]);
  }

  static parseResumeKey(value: string): { epoch: string; senderIncarnation: string; urgent: boolean; channel: LinkChannel } | undefined {
    try {
      const parsed: unknown = JSON.parse(value);
      if (!Array.isArray(parsed)) return undefined;
      if (parsed.length === 3 && typeof parsed[0] === 'string' && typeof parsed[1] === 'boolean' && typeof parsed[2] === 'string') {
        return { epoch: parsed[0], senderIncarnation: '', urgent: parsed[1], channel: parsed[2] as LinkChannel };
      }
      if (parsed.length !== 4 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string' ||
          typeof parsed[2] !== 'boolean' || typeof parsed[3] !== 'string') return undefined;
      return { epoch: parsed[0], senderIncarnation: parsed[1], urgent: parsed[2], channel: parsed[3] as LinkChannel };
    } catch { return undefined }
  }

  async enqueue<TBody>(
    peerId: PeerDeviceId,
    channel: LinkChannel,
    epoch: string,
    urgent: boolean,
    id: string,
    create: (seq: number) => LinkEnvelope<TBody>,
    expiresAt?: number,
  ): Promise<LinkQueueResult> {
    return this.serialize(async() => {
      this.requireInitialized();
      const existing = this.outgoingIds.get(this.idKey(peerId, epoch, id));
      if (existing && !this.outgoingExpiredIds.has(this.sequenceKey(peerId, epoch, id, existing.seq))) {
        if (existing.channel !== channel || existing.urgent !== urgent) throw new Error('Envelope id was already used on another stream');
        return { id, seq: existing.seq, newlyQueued: false };
      }
      if (existing && (existing.channel !== channel || existing.urgent !== urgent)) throw new Error('Envelope id was already used on another stream');
      const key = this.channelKey(peerId, channel, epoch, urgent);
      const seq = (this.outgoingWatermarks.get(key) ?? 0) + 1;
      const envelope = create(seq);
      await this.append({ kind: 'outbox-put', envelope, ...(expiresAt === undefined ? {} : { expiresAt }) });
      return { id, seq, newlyQueued: true };
    });
  }

  pending(peerId: PeerDeviceId, channel?: LinkChannel): LinkEnvelope[] {
    const result: LinkEnvelope[] = [];
    for (const [key, entries] of this.outbox) {
      if (!key.startsWith(`${ peerId }\u0000`)) continue;
      result.push(...[...entries.values()].filter(envelope => !channel || envelope.channel === channel));
    }
    return result.sort((a, b) => Number(!a.urgent) - Number(!b.urgent) || a.channel.localeCompare(b.channel) || a.seq - b.seq);
  }

  epochsForPeer(peerId: PeerDeviceId): Set<string> {
    const epochs = new Set<string>();
    const prefix = `${ peerId }\u0000`;
    for (const key of [...this.outbox.keys(), ...this.inbox.keys()]) {
      if (!key.startsWith(prefix)) continue;
      const scope = LinkJournal.parseResumeKey(key.slice(prefix.length));
      if (scope) epochs.add(scope.epoch);
    }
    for (const key of [...this.outgoingIds.keys(), ...this.incomingIds.keys()]) {
      if (key.startsWith(prefix)) epochs.add(this.splitIdKey(key).epoch);
    }
    return epochs;
  }

  peerIds(): Set<PeerDeviceId> {
    const peers = new Set<PeerDeviceId>();
    for (const map of [this.outbox, this.inbox, this.outgoingWatermarks, this.outgoingConsumedWatermarks, this.outgoingSeqIds, this.consumedWatermarks, this.incomingSeqIds]) {
      for (const key of map.keys()) {
        const separator = key.indexOf('\u0000');
        if (separator > 0) peers.add(key.slice(0, separator));
      }
    }
    for (const map of [this.outgoingIds, this.incomingIds]) {
      for (const key of map.keys()) {
        const separator = key.indexOf('\u0000');
        if (separator > 0) peers.add(key.slice(0, separator));
      }
    }
    return peers;
  }

  expiresAt(peerId: PeerDeviceId, epoch: string, id: string, seq?: number): number | null {
    const identity = this.outgoingIds.get(this.idKey(peerId, epoch, id));
    const targetSeq = seq ?? identity?.seq;
    return targetSeq === undefined ? null : this.outgoingExpiries.get(this.sequenceKey(peerId, epoch, id, targetSeq)) ?? null;
  }

  outgoingIdentity(peerId: PeerDeviceId, epoch: string, id: string): (OutgoingIdentity & { expired: boolean }) | undefined {
    const key = this.idKey(peerId, epoch, id);
    const identity = this.outgoingIds.get(key);
    return identity ? { ...identity, expired: this.outgoingExpiredIds.has(this.sequenceKey(peerId, epoch, id, identity.seq)) } : undefined;
  }

  matchesOutgoing(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number, id: string): boolean {
    return this.outgoingSeqIds.get(this.channelKey(peerId, channel, epoch, urgent))?.get(seq) === id;
  }

  async markAttempted(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number, id: string): Promise<void> {
    await this.serialize(async() => {
      this.requireInitialized();
      const idKey = this.sequenceKey(peerId, epoch, id, seq);
      const entry = this.outbox.get(this.channelKey(peerId, channel, epoch, urgent))?.get(seq);
      if (!entry || entry.id !== id || this.outgoingExpiredIds.has(idKey) || this.outgoingAttemptedIds.has(idKey)) return;
      await this.append({ kind: 'outbox-attempt', peerId, channel, epoch, urgent, seq, id });
    });
  }

  async markDeliveredThrough(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number, id: string): Promise<DeliveredLinkEnvelope[]> {
    return this.serialize(async() => {
      const key = this.channelKey(peerId, channel, epoch, urgent);
      const entries = this.outbox.get(key);
      if (this.outgoingSeqIds.get(key)?.get(seq) !== id) return [];
      const delivered = [...(entries?.values() ?? [])]
        .filter(envelope => envelope.seq <= seq)
        .sort((a, b) => a.seq - b.seq)
        .map(envelope => ({ envelope, expired: this.outgoingExpiredIds.has(this.sequenceKey(peerId, epoch, envelope.id, envelope.seq)) }));
      if (!delivered.length) return [];
      await this.append({ kind: 'outbox-ack-through', peerId, channel, epoch, urgent, seq, id });
      return delivered;
    });
  }

  async markOutgoingConsumedThrough(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number): Promise<ConsumedLinkEnvelope[]> {
    return this.serialize(async() => {
      const key = this.channelKey(peerId, channel, epoch, urgent);
      const current = this.outgoingConsumedWatermarks.get(key) ?? 0;
      const limit = Math.min(seq, this.outgoingWatermarks.get(key) ?? 0);
      if (!Number.isSafeInteger(limit) || limit <= current || !this.outgoingSeqIds.get(key)?.has(limit)) return [];
      const consumed: ConsumedLinkEnvelope[] = [];
      const seqIds = this.outgoingSeqIds.get(key)!;
      for (let next = current + 1; next <= limit; next++) {
        const id = seqIds.get(next);
        if (id && !this.outgoingDeadLetterIds.has(this.idKey(peerId, epoch, id))) {
          consumed.push({ id, channel, seq: next, expired: this.outgoingExpiredIds.has(this.sequenceKey(peerId, epoch, id, next)) });
        }
      }
      await this.append({ kind: 'outbox-consumed-through', peerId, channel, epoch, urgent, seq: limit });
      return consumed;
    });
  }

  async markOutgoingDeadLetter(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number, error: string): Promise<{ id: string; newlyDeadLettered: boolean } | undefined> {
    return this.serialize(async() => {
      const key = this.channelKey(peerId, channel, epoch, urgent);
      const id = this.outgoingSeqIds.get(key)?.get(seq);
      if (!id) return undefined;
      const idKey = this.idKey(peerId, epoch, id);
      const newlyDeadLettered = !this.outgoingDeadLetterIds.has(idKey);
      if (newlyDeadLettered) await this.append({ kind: 'outbox-dead-letter', peerId, channel, epoch, urgent, seq, id, error });
      return { id, newlyDeadLettered };
    });
  }

  deadLettersThrough(peerId: PeerDeviceId): Record<string, DeadLetterLinkEnvelope[]> {
    const result: Record<string, DeadLetterLinkEnvelope[]> = {};
    const prefix = `${ peerId }\u0000`;
    for (const idKey of this.incomingDeadLetterIds) {
      if (!idKey.startsWith(prefix)) continue;
      const identity = this.incomingIds.get(idKey);
      if (!identity) continue;
      const scope = LinkJournal.resumeKey(identity.channel, identity.epoch, identity.urgent, identity.senderIncarnation);
      const entries = result[scope] ?? [];
      entries.push({ seq: identity.seq, error: this.incomingDeadLetterErrors.get(idKey) ?? 'Handler failed after retries' });
      result[scope] = entries;
    }
    for (const entries of Object.values(result)) entries.sort((a, b) => a.seq - b.seq);
    return result;
  }

  consumedThrough(peerId: PeerDeviceId): Record<string, number> {
    const consumed: Record<string, number> = {};
    const prefix = `${ peerId }\u0000`;
    for (const [key, seq] of this.consumedWatermarks) {
      if (key.startsWith(prefix)) consumed[key.slice(prefix.length)] = seq;
    }
    return consumed;
  }

  storedAck(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean): { seq: number; id: string } | undefined {
    const key = this.channelKey(peerId, channel, epoch, urgent, this.peerIncarnations.get(peerId) ?? '');
    const seqIds = this.incomingSeqIds.get(key);
    let seq = this.consumedWatermarks.get(key) ?? 0;
    while (seqIds?.has(seq + 1)) seq += 1;
    if (!seq) return undefined;
    const id = seqIds?.get(seq);
    return id ? { seq, id } : undefined;
  }

  async expire(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number, id: string, peerStoredThrough?: number): Promise<{ envelope: LinkEnvelope; newlyExpired: boolean } | undefined> {
    return this.serialize(async() => {
      const entry = this.outbox.get(this.channelKey(peerId, channel, epoch, urgent))?.get(seq);
      const idKey = this.sequenceKey(peerId, epoch, id, seq);
      if (!entry || entry.id !== id) return undefined;
      const newlyExpired = !this.outgoingExpiredIds.has(idKey);
      if (newlyExpired && this.outgoingAttemptedIds.has(idKey) && (peerStoredThrough === undefined || peerStoredThrough >= seq)) return undefined;
      if (newlyExpired) await this.append({ kind: 'outbox-expire', peerId, channel, epoch, urgent, seq, id });
      const envelope = this.outbox.get(this.channelKey(peerId, channel, epoch, urgent))?.get(seq);
      return envelope ? { envelope, newlyExpired } : undefined;
    });
  }

  async storeIncoming(envelope: LinkEnvelope, senderIncarnation: string): Promise<InboxStoreResult> {
    return this.persistIncoming(envelope, senderIncarnation);
  }

  /** Retains only identity/sequence metadata for a refused envelope so later lane entries can advance. */
  async storeRejectedIncoming(envelope: LinkEnvelope, senderIncarnation: string): Promise<InboxStoreResult> {
    return this.persistIncoming({ ...envelope, type: LINK_REJECTED_ENVELOPE_TYPE, body: null }, senderIncarnation);
  }

  private persistIncoming(envelope: LinkEnvelope, senderIncarnation: string): Promise<InboxStoreResult> {
    return this.serialize(async() => {
      this.requireInitialized();
      const key = this.channelKey(envelope.from, envelope.channel, envelope.epoch, !!envelope.urgent, senderIncarnation);
      const duplicate = this.incomingIds.get(this.idKey(envelope.from, envelope.epoch, envelope.id, senderIncarnation));
      if (duplicate) {
        if (duplicate.channel !== envelope.channel || duplicate.urgent !== !!envelope.urgent) throw new Error('Envelope id reused with different stream');
        if (duplicate.seq === envelope.seq) return 'duplicate';
        const retryAfterExpiry = duplicate.expired && envelope.type !== LINK_EXPIRED_ENVELOPE_TYPE && envelope.seq > duplicate.seq;
        const lateExpiredTombstone = envelope.type === LINK_EXPIRED_ENVELOPE_TYPE && envelope.seq < duplicate.seq;
        if (!retryAfterExpiry && !lateExpiredTombstone) {
          throw new Error('Envelope id reused with different sequence');
        }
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
        await this.append({ kind: 'inbox-seen', peerId: envelope.from, id: envelope.id, epoch: envelope.epoch,
          channel: envelope.channel, urgent: !!envelope.urgent, seq: envelope.seq, senderIncarnation });
        return 'duplicate';
      }
      await this.append({ kind: 'inbox-put', envelope, senderIncarnation });
      return 'stored';
    });
  }

  incomingStatus(peerId: PeerDeviceId, epoch: string, id: string): IncomingLinkStatus | undefined {
    const senderIncarnation = this.peerIncarnations.get(peerId) ?? '';
    const idKey = this.idKey(peerId, epoch, id, senderIncarnation);
    const identity = this.incomingIds.get(idKey);
    if (!identity) return undefined;
    const key = this.channelKey(peerId, identity.channel, identity.epoch, identity.urgent, identity.senderIncarnation);
    const deadLetter = this.incomingDeadLetterErrors.get(idKey);
    return {
      ...identity,
      consumed: identity.seq <= (this.consumedWatermarks.get(key) ?? 0),
      ...(deadLetter === undefined ? {} : { deadLetter }),
    };
  }

  /** Returns only the next unprocessed sequence for a channel/lane/epoch. */
  nextIncoming(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean): LinkEnvelope | undefined {
    const key = this.channelKey(peerId, channel, epoch, urgent, this.peerIncarnations.get(peerId) ?? '');
    return this.inbox.get(key)?.get((this.consumedWatermarks.get(key) ?? 0) + 1);
  }

  pendingIncoming(peerId: PeerDeviceId, channel?: LinkChannel): LinkEnvelope[] {
    const result: LinkEnvelope[] = [];
    for (const [key, entries] of this.inbox) {
      if (!key.startsWith(`${ peerId }\u0000`)) continue;
      result.push(...[...entries.values()].filter(envelope => !channel || envelope.channel === channel));
    }
    return result.sort((a, b) => Number(!a.urgent) - Number(!b.urgent) || a.channel.localeCompare(b.channel) || a.seq - b.seq);
  }

  async markConsumed(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number, id: string): Promise<boolean> {
    return this.serialize(async() => {
      const key = this.channelKey(peerId, channel, epoch, urgent, this.peerIncarnations.get(peerId) ?? '');
      const envelope = this.inbox.get(key)?.get(seq);
      if (!envelope || envelope.id !== id || seq !== (this.consumedWatermarks.get(key) ?? 0) + 1) return false;
      await this.append({ kind: 'inbox-consume', peerId, epoch, channel, urgent, seq, id, senderIncarnation: this.peerIncarnations.get(peerId) ?? '' });
      return true;
    });
  }

  async markDeadLetterIncoming(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number, id: string, error: string): Promise<boolean> {
    return this.serialize(async() => {
      const key = this.channelKey(peerId, channel, epoch, urgent, this.peerIncarnations.get(peerId) ?? '');
      const envelope = this.inbox.get(key)?.get(seq);
      if (!envelope || envelope.id !== id || seq !== (this.consumedWatermarks.get(key) ?? 0) + 1) return false;
      await this.append({ kind: 'inbox-dead-letter', peerId, epoch, channel, urgent, seq, id, error,
        senderIncarnation: this.peerIncarnations.get(peerId) ?? '' });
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

  /** Out-of-order inbox rows beyond each contiguous stored watermark, compressed into ranges. */
  storedAhead(peerId: PeerDeviceId): Record<string, Array<{ from: number; to: number }>> {
    const ahead: Record<string, Array<{ from: number; to: number }>> = {};
    const prefix = `${ peerId }\u0000`;
    for (const [key, seqIds] of this.incomingSeqIds) {
      if (!key.startsWith(prefix)) continue;
      let contiguous = this.consumedWatermarks.get(key) ?? 0;
      while (seqIds.has(contiguous + 1)) contiguous += 1;
      const sequences = [...seqIds.keys()].filter(seq => seq > contiguous).sort((a, b) => a - b);
      if (!sequences.length) continue;
      const ranges: Array<{ from: number; to: number }> = [];
      for (const seq of sequences) {
        const last = ranges[ranges.length - 1];
        if (last && seq === last.to + 1) last.to = seq;
        else ranges.push({ from: seq, to: seq });
      }
      ahead[key.slice(prefix.length)] = ranges;
    }
    return ahead;
  }

  async dropPeer(peerId: PeerDeviceId): Promise<void> {
    await this.serialize(async() => {
      this.requireInitialized();
      await this.append({ kind: 'peer-drop', peerId });
    });
  }

  async dropPeerEpoch(peerId: PeerDeviceId, epoch: string): Promise<void> {
    await this.serialize(async() => {
      this.requireInitialized();
      await this.append({ kind: 'peer-epoch-drop', peerId, epoch });
    });
  }

  async countPending(peerId: PeerDeviceId, channel?: LinkChannel): Promise<number> {
    return this.pending(peerId, channel).filter(envelope => !this.outgoingExpiredIds.has(this.sequenceKey(peerId, envelope.epoch, envelope.id, envelope.seq))).length;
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
    snapshot.push({ kind: 'journal-incarnation', id: this.incarnationId });
    for (const [peerId, incarnation] of this.peerIncarnations) {
      snapshot.push({ kind: 'peer-incarnation', peerId, incarnation,
        outgoing: { incarnation: this.outgoingPeerIncarnations.get(peerId) ?? incarnation, resetOutgoing: false } });
    }
    for (const [key, seq] of this.outgoingWatermarks) {
      const scope = this.splitChannelKey(key);
      snapshot.push({ kind: 'outbox-watermark', ...scope, seq });
    }
    for (const [key, sequences] of this.outgoingSeqIds) {
      const scope = this.splitChannelKey(key);
      for (const [seq, id] of sequences) snapshot.push({ kind: 'outbox-drop', ...scope, seq, id });
    }
    for (const [peerIdAndId, identity] of this.outgoingIds) {
      const { peerId, id } = this.splitIdKey(peerIdAndId);
      const scope = { peerId, channel: identity.channel, epoch: identity.epoch, urgent: identity.urgent };
      const laneKey = this.channelKey(peerId, identity.channel, identity.epoch, identity.urgent);
      // Historical IDs remain idempotent without reviving a sequence that belongs to a newer peer incarnation.
      if (this.outgoingSeqIds.get(laneKey)?.get(identity.seq) !== id) snapshot.push({ kind: 'outbox-id', ...scope, seq: identity.seq, id });
      if (this.outgoingAttemptedIds.has(this.sequenceKey(peerId, identity.epoch, id, identity.seq))) {
        snapshot.push({ kind: 'outbox-attempt', ...scope, seq: identity.seq, id });
      }
      if (this.outgoingExpiredIds.has(this.sequenceKey(peerId, identity.epoch, id, identity.seq))) {
        snapshot.push({ kind: 'outbox-expired-id', ...scope, seq: identity.seq, id });
      }
      if (this.outgoingDeadLetterIds.has(peerIdAndId)) {
        snapshot.push({ kind: 'outbox-dead-letter', ...scope, seq: identity.seq, id, error: this.outgoingDeadLetterErrors.get(peerIdAndId) ?? 'Handler failed after retries' });
      }
    }
    for (const [key, seq] of this.outgoingConsumedWatermarks) {
      snapshot.push({ kind: 'outbox-consumed-through', ...this.splitChannelKey(key), seq });
    }
    for (const entries of this.outbox.values()) {
      for (const envelope of entries.values()) {
        const expiresAt = this.expiresAt(envelope.to, envelope.epoch, envelope.id, envelope.seq);
        snapshot.push({ kind: 'outbox-put', envelope, ...(expiresAt === null ? {} : { expiresAt }) });
        if (this.outgoingAttemptedIds.has(this.sequenceKey(envelope.to, envelope.epoch, envelope.id, envelope.seq))) {
          snapshot.push({ kind: 'outbox-attempt', peerId: envelope.to, channel: envelope.channel, epoch: envelope.epoch, urgent: !!envelope.urgent, seq: envelope.seq, id: envelope.id });
        }
        if (this.outgoingExpiredIds.has(this.sequenceKey(envelope.to, envelope.epoch, envelope.id, envelope.seq))) {
          snapshot.push({ kind: 'outbox-expire', peerId: envelope.to, channel: envelope.channel, epoch: envelope.epoch, urgent: !!envelope.urgent, seq: envelope.seq, id: envelope.id });
        }
      }
    }
    for (const [peerIdAndId, identity] of this.incomingIds) {
      const { peerId, id } = this.splitIdKey(peerIdAndId);
      const scope = { peerId, epoch: identity.epoch, channel: identity.channel, urgent: identity.urgent };
      snapshot.push({ kind: 'inbox-seen', ...scope, id, seq: identity.seq, senderIncarnation: identity.senderIncarnation,
        ...(identity.expired ? { expired: true } : {}) });
      if (this.incomingDeadLetterIds.has(peerIdAndId)) {
        snapshot.push({ kind: 'inbox-dead-letter', ...scope, seq: identity.seq, id, error: this.incomingDeadLetterErrors.get(peerIdAndId) ?? 'Handler failed after retries' });
      }
    }
    for (const [key, seq] of this.consumedWatermarks) {
      const scope = this.splitChannelKey(key);
      // Replay consume records need the envelope id; a watermark can be advanced without retaining bodies.
      snapshot.push({ kind: 'inbox-consume', ...scope, seq, id: this.incomingSeqIds.get(key)?.get(seq) ?? '' });
    }
    for (const entries of this.inbox.values()) {
      for (const envelope of entries.values()) snapshot.push({ kind: 'inbox-put', envelope,
        senderIncarnation: this.peerIncarnations.get(envelope.from) ?? '' });
    }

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
    if (record.kind === 'journal-incarnation') {
      this.incarnation = record.id;
      return;
    }
    if (record.kind === 'peer-incarnation') {
      const previous = this.peerIncarnations.get(record.peerId);
      if (previous !== record.incarnation) this.dropIncomingPeerState(record.peerId);
      this.peerIncarnations.set(record.peerId, record.incarnation);
      if (record.outgoing) {
        if (record.outgoing.resetOutgoing) this.resetOutgoingPeerState(record.peerId, record.outgoing.pending ?? []);
        this.outgoingPeerIncarnations.set(record.peerId, record.outgoing.incarnation);
        this.legacyOutgoingResetPeers.delete(record.peerId);
      } else {
        const outgoingIncarnation = this.outgoingPeerIncarnations.get(record.peerId);
        if ((previous !== undefined && previous !== record.incarnation) ||
            (outgoingIncarnation !== undefined && outgoingIncarnation !== record.incarnation)) {
          this.legacyOutgoingResetPeers.add(record.peerId);
        }
        this.outgoingPeerIncarnations.set(record.peerId, record.incarnation);
      }
      return;
    }
    if (record.kind === 'outbox-put') {
      const envelope = record.envelope;
      const key = this.channelKey(envelope.to, envelope.channel, envelope.epoch, !!envelope.urgent);
      const entries = this.outbox.get(key) ?? new Map<number, LinkEnvelope>();
      entries.set(envelope.seq, envelope);
      this.outbox.set(key, entries);
      this.outgoingIds.set(this.idKey(envelope.to, envelope.epoch, envelope.id), {
        channel: envelope.channel, seq: envelope.seq, epoch: envelope.epoch, urgent: !!envelope.urgent,
      });
      const seqIds = this.outgoingSeqIds.get(key) ?? new Map<number, string>();
      seqIds.set(envelope.seq, envelope.id);
      this.outgoingSeqIds.set(key, seqIds);
      if (record.expiresAt !== undefined) this.outgoingExpiries.set(this.sequenceKey(envelope.to, envelope.epoch, envelope.id, envelope.seq), record.expiresAt);
      this.outgoingWatermarks.set(key, Math.max(this.outgoingWatermarks.get(key) ?? 0, envelope.seq));
      return;
    }
    if (record.kind === 'outbox-watermark') {
      const key = this.channelKey(record.peerId, record.channel, record.epoch, record.urgent);
      this.outgoingWatermarks.set(key, Math.max(this.outgoingWatermarks.get(key) ?? 0, record.seq));
      return;
    }
    if (record.kind === 'outbox-attempt') {
      this.outgoingAttemptedIds.add(this.sequenceKey(record.peerId, record.epoch, record.id, record.seq));
      return;
    }
    if (record.kind === 'outbox-consumed-through') {
      const key = this.channelKey(record.peerId, record.channel, record.epoch, record.urgent);
      this.outgoingConsumedWatermarks.set(key, Math.max(this.outgoingConsumedWatermarks.get(key) ?? 0, record.seq));
      return;
    }
    if (record.kind === 'outbox-dead-letter') {
      const idKey = this.idKey(record.peerId, record.epoch, record.id);
      this.outgoingDeadLetterIds.add(idKey);
      this.outgoingDeadLetterErrors.set(idKey, record.error);
      return;
    }
    if (record.kind === 'outbox-ack-through') {
      const entries = this.outbox.get(this.channelKey(record.peerId, record.channel, record.epoch, record.urgent));
      for (const seq of [...(entries?.keys() ?? [])]) if (seq <= record.seq) entries?.delete(seq);
      return;
    }
    if (record.kind === 'outbox-expire') {
      const key = this.channelKey(record.peerId, record.channel, record.epoch, record.urgent);
      const entry = this.outbox.get(key)?.get(record.seq);
      if (entry?.id === record.id) this.outbox.get(key)?.set(record.seq, { ...entry, type: LINK_EXPIRED_ENVELOPE_TYPE, body: null });
      this.outgoingExpiredIds.add(this.sequenceKey(record.peerId, record.epoch, record.id, record.seq));
      return;
    }
    if (record.kind === 'outbox-expired-id') {
      this.outgoingExpiredIds.add(this.sequenceKey(record.peerId, record.epoch, record.id, record.seq));
      return;
    }
    if (record.kind === 'outbox-id') {
      this.outgoingIds.set(this.idKey(record.peerId, record.epoch, record.id), {
        channel: record.channel, seq: record.seq, epoch: record.epoch, urgent: record.urgent,
      });
      return;
    }
    if (record.kind === 'outbox-ack' || record.kind === 'outbox-drop') {
      this.outbox.get(this.channelKey(record.peerId, record.channel, record.epoch, record.urgent))?.delete(record.seq);
      if (record.kind === 'outbox-drop') {
        this.outgoingIds.set(this.idKey(record.peerId, record.epoch, record.id), {
          channel: record.channel, seq: record.seq, epoch: record.epoch, urgent: record.urgent,
        });
        const key = this.channelKey(record.peerId, record.channel, record.epoch, record.urgent);
        const seqIds = this.outgoingSeqIds.get(key) ?? new Map<number, string>();
        seqIds.set(record.seq, record.id);
        this.outgoingSeqIds.set(key, seqIds);
      }
      return;
    }
    if (record.kind === 'inbox-seen') {
      const senderIncarnation = record.senderIncarnation ?? this.peerIncarnations.get(record.peerId) ?? '';
      this.rememberIncoming(record.peerId, record.id, record.channel, record.epoch, record.urgent, record.seq, senderIncarnation, record.expired ?? false);
      return;
    }
    if (record.kind === 'inbox-put') {
      const envelope = record.envelope;
      const senderIncarnation = record.senderIncarnation ?? this.peerIncarnations.get(envelope.from) ?? '';
      const key = this.channelKey(envelope.from, envelope.channel, envelope.epoch, !!envelope.urgent, senderIncarnation);
      const entries = this.inbox.get(key) ?? new Map<number, LinkEnvelope>();
      entries.set(envelope.seq, envelope);
      this.inbox.set(key, entries);
      this.rememberIncoming(envelope.from, envelope.id, envelope.channel, envelope.epoch, !!envelope.urgent, envelope.seq,
        senderIncarnation, envelope.type === LINK_EXPIRED_ENVELOPE_TYPE);
      return;
    }
    if (record.kind === 'inbox-consume') {
      const senderIncarnation = record.senderIncarnation ?? this.peerIncarnations.get(record.peerId) ?? '';
      const key = this.channelKey(record.peerId, record.channel, record.epoch, record.urgent, senderIncarnation);
      this.inbox.get(key)?.delete(record.seq);
      this.consumedWatermarks.set(key, Math.max(this.consumedWatermarks.get(key) ?? 0, record.seq));
      return;
    }
    if (record.kind === 'inbox-dead-letter') {
      const senderIncarnation = record.senderIncarnation ?? this.peerIncarnations.get(record.peerId) ?? '';
      const key = this.channelKey(record.peerId, record.channel, record.epoch, record.urgent, senderIncarnation);
      const idKey = this.idKey(record.peerId, record.epoch, record.id, senderIncarnation);
      this.inbox.get(key)?.delete(record.seq);
      this.incomingDeadLetterIds.add(idKey);
      this.incomingDeadLetterErrors.set(idKey, record.error);
      this.consumedWatermarks.set(key, Math.max(this.consumedWatermarks.get(key) ?? 0, record.seq));
      return;
    }
    if (record.kind === 'peer-epoch-drop') {
      this.dropPeerEpochState(record.peerId, record.epoch);
      return;
    }
    const peerPrefix = `${ record.peerId }\u0000`;
    this.dropPeerState(record.peerId, peerPrefix);
    this.peerIncarnations.delete(record.peerId);
    this.outgoingPeerIncarnations.delete(record.peerId);
    this.legacyOutgoingResetPeers.delete(record.peerId);
  }

  private pendingOutgoingAfterReset(peerId: PeerDeviceId): OutgoingResetEntry[] {
    const prefix = `${ peerId }\u0000`;
    const pending: OutgoingResetEntry[] = [];
    for (const [key, entries] of this.outbox) {
      if (!key.startsWith(prefix)) continue;
      for (const envelope of entries.values()) {
        const oldSequenceKey = this.sequenceKey(peerId, envelope.epoch, envelope.id, envelope.seq);
        if (envelope.type === LINK_EXPIRED_ENVELOPE_TYPE || this.outgoingExpiredIds.has(oldSequenceKey)) continue;
        const expiresAt = this.outgoingExpiries.get(oldSequenceKey);
        pending.push({ envelope, ...(expiresAt === undefined ? {} : { expiresAt }) });
      }
    }
    pending.sort((left, right) => {
      const a = left.envelope;
      const b = right.envelope;
      const aLane = JSON.stringify([a.epoch, !!a.urgent, a.channel]);
      const bLane = JSON.stringify([b.epoch, !!b.urgent, b.channel]);
      return aLane.localeCompare(bLane) || a.seq - b.seq;
    });
    const nextByLane = new Map<string, number>();
    return pending.map(entry => {
      const envelope = entry.envelope;
      const lane = JSON.stringify([envelope.epoch, !!envelope.urgent, envelope.channel]);
      const seq = (nextByLane.get(lane) ?? 0) + 1;
      nextByLane.set(lane, seq);
      return { ...entry, envelope: { ...envelope, seq } };
    });
  }

  private resetOutgoingPeerState(peerId: PeerDeviceId, pending: OutgoingResetEntry[]): void {
    const prefix = `${ peerId }\u0000`;
    for (const key of [...this.outbox.keys()]) if (key.startsWith(prefix)) this.outbox.delete(key);
    for (const map of [this.outgoingWatermarks, this.outgoingConsumedWatermarks, this.outgoingSeqIds]) {
      for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
    }
    for (const key of [...this.outgoingExpiries.keys()]) if (key.startsWith(prefix)) this.outgoingExpiries.delete(key);
    for (const key of [...this.outgoingAttemptedIds]) if (key.startsWith(prefix)) this.outgoingAttemptedIds.delete(key);
    for (const { envelope, expiresAt } of pending) {
      const key = this.channelKey(peerId, envelope.channel, envelope.epoch, !!envelope.urgent);
      const sequenceKey = this.sequenceKey(peerId, envelope.epoch, envelope.id, envelope.seq);
      // A prior expired attempt may have used this sequence before the lane was compacted.
      this.outgoingExpiredIds.delete(sequenceKey);
      const entries = this.outbox.get(key) ?? new Map<number, LinkEnvelope>();
      entries.set(envelope.seq, envelope);
      this.outbox.set(key, entries);
      this.outgoingIds.set(this.idKey(peerId, envelope.epoch, envelope.id), {
        channel: envelope.channel, seq: envelope.seq, epoch: envelope.epoch, urgent: !!envelope.urgent,
      });
      const seqIds = this.outgoingSeqIds.get(key) ?? new Map<number, string>();
      seqIds.set(envelope.seq, envelope.id);
      this.outgoingSeqIds.set(key, seqIds);
      this.outgoingWatermarks.set(key, Math.max(this.outgoingWatermarks.get(key) ?? 0, envelope.seq));
      if (expiresAt !== undefined) this.outgoingExpiries.set(sequenceKey, expiresAt);
    }
  }

  private dropIncomingPeerState(peerId: PeerDeviceId): void {
    const prefix = `${ peerId }\u0000`;
    for (const key of [...this.inbox.keys()]) if (key.startsWith(prefix)) this.inbox.delete(key);
    for (const map of [this.consumedWatermarks, this.incomingSeqIds]) {
      for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
    }
    for (const key of [...this.incomingIds.keys()]) if (key.startsWith(prefix)) this.incomingIds.delete(key);
    for (const key of [...this.incomingDeadLetterIds]) if (key.startsWith(prefix)) this.incomingDeadLetterIds.delete(key);
    for (const key of [...this.incomingDeadLetterErrors.keys()]) if (key.startsWith(prefix)) this.incomingDeadLetterErrors.delete(key);
  }

  private dropPeerEpochState(peerId: PeerDeviceId, epoch: string): void {
    const peerPrefix = `${ peerId }\u0000`;
    for (const key of [...this.outbox.keys()]) {
      const scope = key.startsWith(peerPrefix) ? LinkJournal.parseResumeKey(key.slice(peerPrefix.length)) : undefined;
      if (scope?.epoch === epoch) this.outbox.delete(key);
    }
    for (const key of [...this.inbox.keys()]) {
      const scope = key.startsWith(peerPrefix) ? LinkJournal.parseResumeKey(key.slice(peerPrefix.length)) : undefined;
      if (scope?.epoch === epoch) this.inbox.delete(key);
    }
    for (const map of [this.outgoingWatermarks, this.outgoingConsumedWatermarks, this.outgoingSeqIds, this.consumedWatermarks, this.incomingSeqIds]) {
      for (const key of [...map.keys()]) {
        const scope = key.startsWith(peerPrefix) ? LinkJournal.parseResumeKey(key.slice(peerPrefix.length)) : undefined;
        if (scope?.epoch === epoch) map.delete(key);
      }
    }
    this.dropEpochIds(this.outgoingIds, peerId, epoch);
    this.dropEpochIds(this.incomingIds, peerId, epoch);
    for (const set of [this.outgoingExpiredIds, this.outgoingAttemptedIds, this.outgoingDeadLetterIds, this.incomingDeadLetterIds]) {
      for (const key of [...set]) if (key.startsWith(`${ peerPrefix }${ epoch }\u0000`)) set.delete(key);
    }
    for (const map of [this.outgoingExpiries, this.outgoingDeadLetterErrors, this.incomingDeadLetterErrors]) {
      for (const key of [...map.keys()]) if (key.startsWith(`${ peerPrefix }${ epoch }\u0000`)) map.delete(key);
    }
  }

  private dropEpochIds(map: Map<string, OutgoingIdentity> | Map<string, IncomingIdentity>, peerId: PeerDeviceId, epoch: string): void {
    const prefix = `${ peerId }\u0000${ epoch }\u0000`;
    for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
  }

  private dropPeerState(peerId: PeerDeviceId, peerPrefix: string): void {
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
    for (const key of [...this.outgoingDeadLetterIds]) if (key.startsWith(peerPrefix)) this.outgoingDeadLetterIds.delete(key);
    for (const key of [...this.outgoingDeadLetterErrors.keys()]) if (key.startsWith(peerPrefix)) this.outgoingDeadLetterErrors.delete(key);
    for (const key of [...this.outgoingExpiries.keys()]) if (key.startsWith(peerPrefix)) this.outgoingExpiries.delete(key);
    for (const key of [...this.incomingIds.keys()]) if (key.startsWith(peerPrefix)) this.incomingIds.delete(key);
    for (const key of [...this.incomingDeadLetterIds]) if (key.startsWith(peerPrefix)) this.incomingDeadLetterIds.delete(key);
    for (const key of [...this.incomingDeadLetterErrors.keys()]) if (key.startsWith(peerPrefix)) this.incomingDeadLetterErrors.delete(key);
    this.outgoingPeerIncarnations.delete(peerId);
  }

  private rememberIncoming(peerId: PeerDeviceId, id: string, channel: LinkChannel, epoch: string, urgent: boolean, seq: number,
    senderIncarnation: string, expired = false): void {
    const idKey = this.idKey(peerId, epoch, id, senderIncarnation);
    const prior = this.incomingIds.get(idKey);
    if (!prior || seq >= prior.seq) this.incomingIds.set(idKey, { channel, seq, epoch, urgent, expired, senderIncarnation });
    const key = this.channelKey(peerId, channel, epoch, urgent, senderIncarnation);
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

  private channelKey(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, senderIncarnation = this.incarnationId): string {
    return `${ peerId }\u0000${ LinkJournal.resumeKey(channel, epoch, urgent, senderIncarnation) }`;
  }
  private idKey(peerId: PeerDeviceId, epoch: string, id: string, senderIncarnation = this.incarnationId): string {
    return `${ peerId }\u0000${ epoch }\u0000${ senderIncarnation }\u0000${ id }`;
  }
  private sequenceKey(peerId: PeerDeviceId, epoch: string, id: string, seq: number): string {
    return `${ peerId }\u0000${ epoch }\u0000${ this.incarnationId }\u0000${ seq }\u0000${ id }`;
  }
  private splitChannelKey(key: string): { peerId: PeerDeviceId; channel: LinkChannel; epoch: string; urgent: boolean; senderIncarnation: string } {
    const index = key.indexOf('\u0000');
    const scope = LinkJournal.parseResumeKey(key.slice(index + 1));
    if (!scope) throw new Error('Link journal contains an invalid channel scope');
    return { peerId: key.slice(0, index), ...scope };
  }
  private splitIdKey(key: string): { peerId: PeerDeviceId; epoch: string; senderIncarnation: string; id: string } {
    const first = key.indexOf('\u0000');
    const second = key.indexOf('\u0000', first + 1);
    const third = key.indexOf('\u0000', second + 1);
    return { peerId: key.slice(0, first), epoch: key.slice(first + 1, second),
      senderIncarnation: key.slice(second + 1, third), id: key.slice(third + 1) };
  }
}
