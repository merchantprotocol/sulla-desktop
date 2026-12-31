// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PrivateFile } from '../../cloud/device/PrivateFile';
import type { PairedPeerRecord, PeerDirectory, PeerTrustSource } from '../PeerDirectory';
import type { PeerDeviceId } from '../MacLinkContract';
import { PeerKeyFingerprint } from './PeerKeyFingerprint';

interface PeerDirectoryDocument {
  version: 1;
  peers: PairedPeerRecord[];
}

/** Owner-only, atomic and restart-durable paired-Mac directory. Revoked rows are retained as tombstones. */
export class FilePeerDirectory implements PeerDirectory {
  private records: PairedPeerRecord[] = [];
  private loadError: Error | null = null;
  private readonly listeners = new Set<(peers: PairedPeerRecord[]) => void>();
  private readonly fingerprints = new PeerKeyFingerprint();

  constructor(private readonly file: PrivateFile, private readonly now: () => number = Date.now) {
    try {
      const loaded = this.load();
      this.records = loaded.records;
      if (loaded.migrated) this.persist(this.records);
    }
    catch (error) {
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

  findByName(name: string): PairedPeerRecord | undefined {
    const normalized = name.trim().replace(/\s+/g, ' ').toLowerCase();
    for (let index = this.records.length - 1; index >= 0; index--) {
      const record = this.records[index];
      if (record.name.trim().replace(/\s+/g, ' ').toLowerCase() === normalized) return this.clone(record);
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
    const next = [...this.records, { ...peer, addresses: [...peer.addresses], grants: { ...peer.grants }, trustSources: [...peer.trustSources], grantSources: this.cloneGrantSources(peer.grantSources), revokedAt: undefined }];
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
      return { ...record, grants: { useThisMac: false, thisMacCanUse: false }, grantSources: { useThisMac: [], thisMacCanUse: [] }, revokedAt: timestamp };
    });
    if (!changed) return;
    this.persist(next);
    this.records = next;
    this.emitChange();
  }

  async update(deviceId: PeerDeviceId, patch: Partial<Pick<PairedPeerRecord, 'name' | 'dnsName' | 'httpsPort' | 'addresses' | 'trustSource' | 'trustSources' | 'grants' | 'grantSources' | 'isOtherAccount' | 'epoch'>>): Promise<void> {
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
        ...(patch.trustSource === 'lan-accepted' || patch.trustSource === 'sulla-account' || patch.trustSource === 'code' ? { trustSource: patch.trustSource } : {}),
        ...(typeof patch.epoch === 'string' && patch.epoch.trim() ? { epoch: patch.epoch } : {}),
        ...(Array.isArray(patch.trustSources) && patch.trustSources.every(source => source === 'lan-accepted' || source === 'sulla-account' || source === 'code')
          ? { trustSources: [...new Set(patch.trustSources)] } : {}),
        ...(patch.grantSources && this.isGrantSources(patch.grantSources) ? { grantSources: this.cloneGrantSources(patch.grantSources) } : {}),
        ...(patch.grants && typeof patch.grants.useThisMac === 'boolean' && typeof patch.grants.thisMacCanUse === 'boolean'
          ? { grants: { useThisMac: patch.grants.useThisMac, thisMacCanUse: patch.grants.thisMacCanUse } } : {}),
        ...(typeof patch.isOtherAccount === 'boolean' ? { isOtherAccount: patch.isOtherAccount } : {}),
      };
    });
    if (!changed) return;
    this.persist(next);
    this.records = next;
    this.emitChange();
  }

  private load(): { records: PairedPeerRecord[]; migrated: boolean } {
    const contents = this.file.read();
    if (!contents) return { records: [], migrated: false };
    let parsed: Partial<PeerDirectoryDocument>;
    try { parsed = JSON.parse(contents) as Partial<PeerDirectoryDocument> }
    catch { throw new Error('Paired Mac directory is unreadable; pairing is disabled to avoid losing revocation state.') }
    if (parsed.version !== 1 || !Array.isArray(parsed.peers)) {
      throw new Error('Paired Mac directory has an unsupported format; pairing is disabled to avoid losing revocation state.');
    }
    let migrated = false;
    const peers = parsed.peers.map(record => {
      const result = this.migrateRecord(record);
      if (result?.migrated) migrated = true;
      return result?.record ?? null;
    });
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
    return { records: validPeers.map(record => this.clone(record)), migrated };
  }

  private persist(peers: PairedPeerRecord[]): void {
    if (this.loadError) throw this.loadError;
    const document: PeerDirectoryDocument = { version: 1, peers };
    this.file.replace(JSON.stringify(document));
  }

  private emitChange(): void {
    for (const listener of [...this.listeners]) {
      try { listener(this.records.map(peer => this.clone(peer))) } catch { /* observers do not control persistence */ }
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
      && (record.pairingRoute === 'lan' ? record.tailnetLogin === null : record.pairingRoute === 'tailnet')
      && typeof record.dnsName === 'string' && !!record.dnsName
      && (record.trustSource === 'lan-accepted' || record.trustSource === 'sulla-account' || record.trustSource === 'code')
      && Array.isArray(record.trustSources) && record.trustSources.length > 0 && record.trustSources.includes(record.trustSource)
      && record.trustSources.every(source => source === 'lan-accepted' || source === 'sulla-account' || source === 'code')
      && !!record.grants && typeof record.grants.useThisMac === 'boolean' && typeof record.grants.thisMacCanUse === 'boolean'
      && this.isGrantSources(record.grantSources)
      && record.grants.useThisMac === (record.grantSources.useThisMac.length > 0)
      && record.grants.thisMacCanUse === (record.grantSources.thisMacCanUse.length > 0)
      && [...record.grantSources.useThisMac, ...record.grantSources.thisMacCanUse].every(source => record.trustSources.includes(source))
      && typeof record.isOtherAccount === 'boolean'
      && Array.isArray(record.addresses) && (record.addresses.length > 0 || record.trustSource === 'sulla-account')
      && record.addresses.every(address => this.isAddress(address))
      && typeof record.epoch === 'string' && !!record.epoch
      && Number.isInteger(record.httpsPort) && record.httpsPort! >= 1 && record.httpsPort! <= 65535
      && Number.isFinite(record.pairedAt)
      && (record.revokedAt === undefined || Number.isFinite(record.revokedAt));
  }

  private migrateRecord(value: unknown): { record: PairedPeerRecord; migrated: boolean } | null {
    if (!value || typeof value !== 'object') return null;
    const row = value as Partial<PairedPeerRecord> & { grants?: Record<string, unknown> };
    let keyFingerprint: string;
    try { keyFingerprint = this.fingerprints.compute(row.publicKey ?? '') }
    catch { return null }
    const addresses = row.addresses === undefined && typeof row.dnsName === 'string' && Number.isInteger(row.httpsPort)
      ? [`https://${row.dnsName.trim().toLowerCase().replace(/\.$/, '')}:${row.httpsPort}`]
      : row.addresses;
    const trustSource: PeerTrustSource = row.trustSource === 'lan-accepted' || row.trustSource === 'sulla-account' || row.trustSource === 'code'
      ? row.trustSource : 'code';
    const grants = this.migrateGrants(row.grants, row.revokedAt !== undefined, row.trustSource);
    const grantSources = row.revokedAt !== undefined
      ? { useThisMac: [], thisMacCanUse: [] }
      : this.migrateGrantSources(row.grantSources, grants, this.migrateTrustSources(row.trustSources, trustSource));
    const trustSources = this.migrateTrustSources(row.trustSources, trustSource, grantSources);
    const candidate = {
      ...row,
      addresses,
      keyFingerprint,
      trustSource,
      trustSources,
      grants,
      grantSources,
      isOtherAccount: typeof row.isOtherAccount === 'boolean' ? row.isOtherAccount : row.trustSource === 'lan-accepted',
      pairingRoute: row.pairingRoute === 'lan' || row.pairingRoute === 'tailnet'
        ? row.pairingRoute
        : (typeof row.tailnetLogin === 'string' && row.tailnetLogin.trim() ? 'tailnet' : 'lan'),
    };
    if (!this.isValid(candidate)) return null;
    const grantsValid = !!row.grants && typeof row.grants.useThisMac === 'boolean' && typeof row.grants.thisMacCanUse === 'boolean';
    const migrated = row.trustSource !== candidate.trustSource || !grantsValid || row.keyFingerprint !== keyFingerprint
      || typeof row.isOtherAccount !== 'boolean'
      || !Array.isArray(row.trustSources)
      || JSON.stringify(row.trustSources) !== JSON.stringify(candidate.trustSources)
      || JSON.stringify(row.grantSources) !== JSON.stringify(candidate.grantSources)
      || (row.addresses === undefined && addresses !== undefined)
      || (row.pairingRoute !== candidate.pairingRoute);
    return { record: this.clone(candidate), migrated };
  }

  private migrateGrants(value: unknown, revoked: boolean, trustSource: unknown): PairedPeerRecord['grants'] {
    if (revoked) return { useThisMac: false, thisMacCanUse: false };
    if (value && typeof value === 'object') {
      const grants = value as Record<string, unknown>;
      if (typeof grants.useThisMac === 'boolean' && typeof grants.thisMacCanUse === 'boolean') {
        return { useThisMac: grants.useThisMac, thisMacCanUse: grants.thisMacCanUse };
      }
      // The draft branch used the v1.4 names. Translate once on load; only the v1.4a
      // names are written back to disk or exposed to callers.
      if (typeof grants.inbound === 'boolean' && typeof grants.outbound === 'boolean') {
        return { useThisMac: grants.inbound, thisMacCanUse: grants.outbound };
      }
    }
    return trustSource === 'lan-accepted'
      ? { useThisMac: true, thisMacCanUse: false }
      : { useThisMac: true, thisMacCanUse: true };
  }

  private migrateTrustSources(value: unknown, trustSource: unknown, grantSources?: PairedPeerRecord['grantSources']): PairedPeerRecord['trustSources'] {
    const primary = trustSource === 'lan-accepted' || trustSource === 'sulla-account' || trustSource === 'code' ? trustSource : 'code';
    const known = Array.isArray(value)
      ? value.filter((source): source is PairedPeerRecord['trustSource'] => source === 'lan-accepted' || source === 'sulla-account' || source === 'code')
      : [];
    return [...new Set<PairedPeerRecord['trustSource']>([
      ...known,
      ...(grantSources ? [...grantSources.useThisMac, ...grantSources.thisMacCanUse] : []),
      primary,
    ])];
  }

  private migrateGrantSources(value: unknown, grants: PairedPeerRecord['grants'], trustSources: PairedPeerRecord['trustSources']): PairedPeerRecord['grantSources'] {
    if (this.isGrantSources(value)) {
      return {
        useThisMac: [...new Set(value.useThisMac)],
        thisMacCanUse: [...new Set(value.thisMacCanUse)],
      };
    }
    const fallback = trustSources.includes('code') ? 'code'
      : trustSources.includes('sulla-account') ? 'sulla-account'
        : trustSources[0];
    return {
      useThisMac: grants.useThisMac ? [fallback] : [],
      thisMacCanUse: grants.thisMacCanUse ? [fallback] : [],
    };
  }

  private isGrantSources(value: unknown): value is PairedPeerRecord['grantSources'] {
    if (!value || typeof value !== 'object') return false;
    const sources = value as Partial<PairedPeerRecord['grantSources']>;
    const valid = (items: unknown): items is PeerTrustSource[] => Array.isArray(items) && items.every(source => source === 'lan-accepted' || source === 'sulla-account' || source === 'code');
    return valid(sources.useThisMac) && valid(sources.thisMacCanUse);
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
    return { ...record, addresses: [...record.addresses], grants: { ...record.grants }, trustSources: [...record.trustSources], grantSources: this.cloneGrantSources(record.grantSources) };
  }

  private cloneGrantSources(sources: PairedPeerRecord['grantSources']): PairedPeerRecord['grantSources'] {
    return { useThisMac: [...sources.useThisMac], thisMacCanUse: [...sources.thisMacCanUse] };
  }
}
