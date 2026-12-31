// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PrivateFile } from '../../cloud/device/PrivateFile';
import type { PairedPeerRecord, PeerDirectory } from '../PeerDirectory';
import type { PeerDeviceId } from '../MacLinkContract';

interface PeerDirectoryDocument {
  version: 1;
  peers: PairedPeerRecord[];
}

/** Owner-only, atomic and restart-durable paired-Mac directory. Revoked rows are retained as tombstones. */
export class FilePeerDirectory implements PeerDirectory {
  private records: PairedPeerRecord[];
  private loadError: Error | null = null;
  private readonly listeners = new Set<(peers: PairedPeerRecord[]) => void>();

  constructor(private readonly file: PrivateFile, private readonly now: () => number = Date.now) {
    try { this.records = this.load() }
    catch (error) {
      this.records = [];
      this.loadError = error instanceof Error ? error : new Error('Paired Mac directory is unreadable.');
    }
  }

  list(): PairedPeerRecord[] {
    const active = new Map<PeerDeviceId, PairedPeerRecord>();
    for (const record of this.records) if (record.revokedAt === undefined) active.set(record.deviceId, record);
    return [...active.values()].map(record => this.clone(record));
  }

  /** Returns the active record, or the most recent revocation tombstone when no active record exists. */
  get(deviceId: PeerDeviceId): PairedPeerRecord | undefined {
    for (let index = this.records.length - 1; index >= 0; index--) {
      const record = this.records[index];
      if (record.deviceId === deviceId && record.revokedAt === undefined) return this.clone(record);
    }
    for (let index = this.records.length - 1; index >= 0; index--) {
      const record = this.records[index];
      if (record.deviceId === deviceId) return this.clone(record);
    }
    return undefined;
  }

  onChange(listener: (peers: PairedPeerRecord[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async add(peer: PairedPeerRecord): Promise<void> {
    if (!this.isValid(peer)) throw new Error('Invalid paired Mac record.');
    if (this.records.some(record => record.deviceId === peer.deviceId && record.revokedAt === undefined)) {
      throw new Error('This Mac is already paired.');
    }
    const next = [...this.records, { ...peer, addresses: [...peer.addresses], revokedAt: undefined }];
    this.persist(next);
    this.records = next;
    this.emitChange();
  }

  async revoke(deviceId: PeerDeviceId): Promise<void> {
    await this.markRevokedByPeer(deviceId);
  }

  async markRevokedByPeer(deviceId: PeerDeviceId): Promise<void> {
    const timestamp = this.now();
    let changed = false;
    const next = this.records.map(record => {
      if (record.deviceId !== deviceId || record.revokedAt !== undefined) return record;
      changed = true;
      return { ...record, revokedAt: timestamp };
    });
    if (!changed) return;
    this.persist(next);
    this.records = next;
    this.emitChange();
  }

  async update(deviceId: PeerDeviceId, patch: Partial<Pick<PairedPeerRecord, 'name' | 'dnsName' | 'httpsPort' | 'addresses'>>): Promise<void> {
    let changed = false;
    const next = this.records.map(record => {
      if (record.deviceId !== deviceId || record.revokedAt !== undefined) return record;
      changed = true;
      return {
        ...record,
        ...(typeof patch.name === 'string' && patch.name.trim() ? { name: patch.name.replace(/\s+/g, ' ').trim().slice(0, 60) } : {}),
        ...(typeof patch.dnsName === 'string' && patch.dnsName.trim() ? { dnsName: patch.dnsName.trim().toLowerCase().replace(/\.$/, '') } : {}),
        ...(Number.isInteger(patch.httpsPort) && patch.httpsPort! > 0 && patch.httpsPort! <= 65535 ? { httpsPort: patch.httpsPort } : {}),
        ...(Array.isArray(patch.addresses) && patch.addresses.every(address => this.isAddress(address)) ? { addresses: this.normalizeAddresses(patch.addresses) } : {}),
      };
    });
    if (!changed) return;
    this.persist(next);
    this.records = next;
    this.emitChange();
  }

  private load(): PairedPeerRecord[] {
    const contents = this.file.read();
    if (!contents) return [];
    let parsed: Partial<PeerDirectoryDocument>;
    try { parsed = JSON.parse(contents) as Partial<PeerDirectoryDocument> }
    catch { throw new Error('Paired Mac directory is unreadable; pairing is disabled to avoid losing revocation state.') }
    if (parsed.version !== 1 || !Array.isArray(parsed.peers)) {
      throw new Error('Paired Mac directory has an unsupported format; pairing is disabled to avoid losing revocation state.');
    }
    const peers = parsed.peers.map(record => this.migrateRecord(record));
    if (peers.some(record => record === null)) {
      throw new Error('Paired Mac directory contains an invalid record; pairing is disabled to avoid losing revocation state.');
    }
    const validPeers = peers as PairedPeerRecord[];
    const activeIds = new Set<PeerDeviceId>();
    for (const record of validPeers) {
      if (record.revokedAt !== undefined) continue;
      if (activeIds.has(record.deviceId)) {
        throw new Error('Paired Mac directory contains duplicate active device IDs; pairing is disabled to avoid ambiguous trust state.');
      }
      activeIds.add(record.deviceId);
    }
    return validPeers.map(record => this.clone(record));
  }

  private persist(peers: PairedPeerRecord[]): void {
    if (this.loadError) throw this.loadError;
    const document: PeerDirectoryDocument = { version: 1, peers };
    this.file.replace(JSON.stringify(document));
  }

  private emitChange(): void {
    const peers = this.list();
    for (const listener of [...this.listeners]) {
      try { listener(peers.map(peer => ({ ...peer }))) } catch { /* observers do not control persistence */ }
    }
  }

  private isValid(value: unknown): value is PairedPeerRecord {
    if (!value || typeof value !== 'object') return false;
    const record = value as Partial<PairedPeerRecord>;
    return typeof record.deviceId === 'string' && !!record.deviceId.trim()
      && typeof record.name === 'string' && !!record.name.trim()
      && (record.platform === 'darwin' || record.platform === 'win32' || record.platform === 'linux')
      && typeof record.publicKey === 'string' && Buffer.from(record.publicKey, 'base64').length === 32
      && typeof record.keyFingerprint === 'string' && !!record.keyFingerprint
      && (record.tailnetLogin === null || (typeof record.tailnetLogin === 'string' && !!record.tailnetLogin))
      && (record.pairingRoute === 'lan' ? record.tailnetLogin === null : record.pairingRoute === 'tailnet' && typeof record.tailnetLogin === 'string' && !!record.tailnetLogin)
      && typeof record.dnsName === 'string' && !!record.dnsName
      && Array.isArray(record.addresses) && record.addresses.length > 0 && record.addresses.every(address => this.isAddress(address))
      && typeof record.epoch === 'string' && !!record.epoch
      && Number.isInteger(record.httpsPort) && record.httpsPort! >= 1 && record.httpsPort! <= 65535
      && Number.isFinite(record.pairedAt)
      && (record.revokedAt === undefined || Number.isFinite(record.revokedAt));
  }

  private migrateRecord(value: unknown): PairedPeerRecord | null {
    if (!value || typeof value !== 'object') return null;
    const row = value as Partial<PairedPeerRecord>;
    const addresses = row.addresses === undefined && typeof row.dnsName === 'string' && Number.isInteger(row.httpsPort)
      ? [`https://${row.dnsName.trim().toLowerCase().replace(/\.$/, '')}:${row.httpsPort}`]
      : row.addresses;
    const candidate = {
      ...row,
      addresses,
      pairingRoute: row.pairingRoute === 'lan' || row.pairingRoute === 'tailnet'
        ? row.pairingRoute
        : (typeof row.tailnetLogin === 'string' && row.tailnetLogin.trim() ? 'tailnet' : 'lan'),
    };
    return this.isValid(candidate) ? this.clone(candidate) : null;
  }

  private isAddress(value: unknown): value is string {
    if (typeof value !== 'string' || !value.trim()) return false;
    try {
      const url = new URL(value);
      return (url.protocol === 'http:' || url.protocol === 'https:')
        && !!url.hostname && !url.username && !url.password
        && (url.pathname === '' || url.pathname === '/') && !url.search && !url.hash;
    } catch { return false }
  }

  private normalizeAddresses(addresses: string[]): string[] {
    return [...new Set(addresses.map(address => new URL(address).origin))];
  }

  private clone(record: PairedPeerRecord): PairedPeerRecord {
    return { ...record, addresses: [...record.addresses] };
  }
}
