// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PrivateFile } from '../../cloud/device/PrivateFile';
import type { MacAccessState } from './MacAccessProtocol';

export interface PendingPeerRequest {
  direction: 'incoming' | 'outgoing';
  /** Remote device id; requester id for incoming requests and host id for outgoing requests. */
  deviceId: string;
  requesterDeviceId: string;
  hostDeviceId: string;
  displayName: string;
  /** Requester's key for incoming rows, host's key for outgoing rows. */
  publicKey: string;
  hostPublicKey: string;
  keyFingerprint: string;
  sourceAddress: string;
  targetAddress?: string;
  firstSeen: number;
  expiresAt: number;
  hostNonce: string;
  requesterNonce: string;
  epoch: string;
  state: MacAccessState;
  grants: Readonly<{ useThisMac: boolean; thisMacCanUse: boolean }>;
}

interface PendingPeerRequestsDocument { version: 1; requests: PendingPeerRequest[] }

/** Durable bounded state machine for untrusted inbound requests and this Mac's awaiting requests. */
export class PendingPeerRequests {
  static readonly PENDING_TTL_MS = 15 * 60_000;
  static readonly REJECTED_TTL_MS = 24 * 60 * 60_000;
  private static readonly MAX_RECORDS = 256;
  private static readonly MAX_OUTGOING = 64;
  private requests: PendingPeerRequest[];

  constructor(private readonly file: PrivateFile, private readonly now: () => number = Date.now) {
    this.requests = this.load();
    this.prune();
  }

  pendingIncoming(): PendingPeerRequest[] {
    this.prune();
    return this.cloneAll().filter(request => request.direction === 'incoming' && request.state === 'pending');
  }

  incoming(deviceId: string): PendingPeerRequest | undefined {
    this.prune();
    const record = this.requests.find(request => request.direction === 'incoming' && request.deviceId === deviceId);
    return record ? this.clone(record) : undefined;
  }

  incomingRecords(): PendingPeerRequest[] {
    this.prune();
    return this.cloneAll().filter(request => request.direction === 'incoming');
  }

  outgoing(): PendingPeerRequest[] {
    this.prune();
    return this.cloneAll().filter(request => request.direction === 'outgoing' && request.state === 'pending');
  }

  queueIncoming(request: PendingPeerRequest): { request: PendingPeerRequest; created: boolean } {
    this.prune();
    const index = this.requests.findIndex(item => item.direction === 'incoming' && item.deviceId === request.deviceId);
    if (index >= 0) {
      const prior = this.requests[index];
      if (prior.publicKey !== request.publicKey || prior.state !== 'pending') return { request: this.clone(prior), created: false };
      const updated = { ...prior, sourceAddress: request.sourceAddress, hostNonce: request.hostNonce, requesterNonce: request.requesterNonce };
      this.requests[index] = updated;
      this.persist();
      return { request: this.clone(updated), created: false };
    }
    if (this.requests.filter(item => item.direction === 'incoming' && item.state === 'pending').length >= 64) {
      throw new Error('Too many pending device access requests. Reject or wait for one to expire.');
    }
    if (this.requests.length >= PendingPeerRequests.MAX_RECORDS) {
      throw new Error('Device access request storage is full. Wait for old requests to expire before retrying.');
    }
    this.requests.push(this.clone(request));
    this.persist();
    return { request: this.clone(request), created: true };
  }

  saveOutgoing(request: PendingPeerRequest): void {
    this.prune();
    const next = this.requests.filter(item => !(item.direction === 'outgoing' && item.deviceId === request.deviceId));
    if (next.filter(item => item.direction === 'outgoing' && item.state === 'pending').length >= PendingPeerRequests.MAX_OUTGOING) {
      throw new Error('Too many outgoing device access requests are already awaiting acceptance.');
    }
    if (next.length >= PendingPeerRequests.MAX_RECORDS) {
      throw new Error('Device access request storage is full. Wait for old requests to expire before retrying.');
    }
    this.requests = next;
    this.requests.push(this.clone(request));
    this.persist();
  }

  acceptIncoming(deviceId: string): PendingPeerRequest | undefined {
    return this.transitionIncoming(deviceId, 'accepted', PendingPeerRequests.PENDING_TTL_MS);
  }

  rejectIncoming(deviceId: string): PendingPeerRequest | undefined {
    return this.transitionIncoming(deviceId, 'rejected', PendingPeerRequests.REJECTED_TTL_MS);
  }

  dropOutgoing(deviceId: string): void {
    const next = this.requests.filter(item => !(item.direction === 'outgoing' && item.deviceId === deviceId));
    if (next.length === this.requests.length) return;
    this.requests = next;
    this.persist();
  }

  private transitionIncoming(deviceId: string, state: 'accepted' | 'rejected', ttl: number): PendingPeerRequest | undefined {
    this.prune();
    const index = this.requests.findIndex(request => request.direction === 'incoming' && request.deviceId === deviceId && request.state === 'pending');
    if (index < 0) return undefined;
    const next = { ...this.requests[index], state, expiresAt: this.now() + ttl };
    this.requests[index] = next;
    this.persist();
    return this.clone(next);
  }

  private prune(): void {
    const next = this.requests.filter(request => request.expiresAt > this.now());
    if (next.length === this.requests.length) return;
    this.requests = next;
    this.persist();
  }

  private load(): PendingPeerRequest[] {
    const contents = this.file.read();
    if (!contents) return [];
    let parsed: Partial<PendingPeerRequestsDocument>;
    try { parsed = JSON.parse(contents) as Partial<PendingPeerRequestsDocument> }
    catch { throw new Error('Pending device access requests are unreadable; key acceptance is disabled to avoid losing rejection tombstones.'); }
    if (parsed.version !== 1 || !Array.isArray(parsed.requests) || parsed.requests.length > 256 || !parsed.requests.every(request => this.isValid(request))) {
      throw new Error('Pending device access requests have an unsupported format; key acceptance is disabled to avoid losing rejection tombstones.');
    }
    return parsed.requests.map(request => this.clone(request));
  }

  private isValid(value: unknown): value is PendingPeerRequest {
    if (!value || typeof value !== 'object') return false;
    const row = value as Partial<PendingPeerRequest>;
    return (row.direction === 'incoming' || row.direction === 'outgoing')
      && typeof row.deviceId === 'string' && !!row.deviceId
      && typeof row.requesterDeviceId === 'string' && !!row.requesterDeviceId
      && typeof row.hostDeviceId === 'string' && !!row.hostDeviceId
      && typeof row.displayName === 'string' && !!row.displayName
      && typeof row.publicKey === 'string' && Buffer.from(row.publicKey, 'base64').length === 32
      && typeof row.hostPublicKey === 'string' && Buffer.from(row.hostPublicKey, 'base64').length === 32
      && typeof row.keyFingerprint === 'string' && !!row.keyFingerprint
      && typeof row.sourceAddress === 'string'
      && (row.targetAddress === undefined || typeof row.targetAddress === 'string')
      && Number.isFinite(row.firstSeen) && Number.isFinite(row.expiresAt)
      && typeof row.hostNonce === 'string' && typeof row.requesterNonce === 'string'
      && typeof row.epoch === 'string' && !!row.epoch
      && !!row.grants && typeof row.grants.useThisMac === 'boolean' && typeof row.grants.thisMacCanUse === 'boolean'
      && (row.state === 'pending' || row.state === 'accepted' || row.state === 'rejected');
  }

  private persist(): void {
    const document: PendingPeerRequestsDocument = { version: 1, requests: this.requests };
    this.file.replace(JSON.stringify(document));
  }

  private cloneAll(): PendingPeerRequest[] { return this.requests.map(request => this.clone(request)) }
  private clone(request: PendingPeerRequest): PendingPeerRequest { return { ...request, grants: { ...request.grants } } }
}
