// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { FilesAppPathPolicy } from './FilesAppPathPolicy';

import type {
  FilesAppGrantDecision,
  FilesAppGrantRecord,
  FilesAppGrantStatus,
} from '@pkg/shared/filesAppBridge';

export interface FilesAppGrantMutationInput {
  authorityId:    string;
  collectionId:   string;
  rootFolder:     string;
  manifestSha256: string;
  appName?:       string;
}

interface FilesAppGrantFilePayload {
  schemaVersion: 1;
  grants:        Record<string, FilesAppGrantRecord>;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

/**
 * Atomic, deny-by-default persistent store for Sulla Files App trust grants.
 * Grants are keyed deterministically by (authorityId, collectionId, rootFolder)
 * and pinned to an exact manifest SHA-256 hash so any manifest change
 * invalidates prior approval until re-approved by the human.
 */
export class FilesAppGrantStore {
  constructor(
    private readonly storageFilePath: string,
    private readonly now: () => number = () => Date.now(),
    private readonly pathPolicy: FilesAppPathPolicy = new FilesAppPathPolicy(),
  ) {}

  computeGrantId(authorityId: string, collectionId: string, rootFolder: string): string {
    const validated = this.validateScope(authorityId, collectionId, rootFolder);

    return this.hashGrantScope(validated.authorityId, validated.collectionId, validated.rootFolder);
  }

  getGrant(authorityId: string, collectionId: string, rootFolder: string): FilesAppGrantRecord | null {
    const scope = this.tryValidateScope(authorityId, collectionId, rootFolder);

    if (!scope) {
      return null;
    }

    const grantId = this.hashGrantScope(scope.authorityId, scope.collectionId, scope.rootFolder);
    const state = this.readState();
    const record = state.grants[grantId];

    if (
      !record ||
      record.authorityId !== scope.authorityId ||
      record.collectionId !== scope.collectionId ||
      record.rootFolder !== scope.rootFolder
    ) {
      return null;
    }

    return { ...record };
  }

  inspectStatus(
    authorityId: string,
    collectionId: string,
    rootFolder: string,
    manifestSha256: string,
  ): FilesAppGrantStatus {
    if (typeof manifestSha256 !== 'string' || !SHA256_HEX_RE.test(manifestSha256.trim())) {
      return 'none';
    }

    const record = this.getGrant(authorityId, collectionId, rootFolder);

    if (!record) {
      return 'none';
    }

    const normalizedSha = manifestSha256.trim().toLowerCase();

    if (record.manifestSha256 !== normalizedSha) {
      return 'manifest-changed';
    }

    if (record.decision === 'allow') {
      return 'granted';
    }

    if (record.decision === 'deny') {
      return 'denied';
    }

    return 'none';
  }

  grant(input: FilesAppGrantMutationInput): FilesAppGrantRecord {
    return this.saveDecision(input, 'allow');
  }

  deny(input: FilesAppGrantMutationInput): FilesAppGrantRecord {
    return this.saveDecision(input, 'deny');
  }

  revoke(authorityId: string, collectionId: string, rootFolder: string): boolean {
    const scope = this.validateScope(authorityId, collectionId, rootFolder);
    const grantId = this.hashGrantScope(scope.authorityId, scope.collectionId, scope.rootFolder);
    const state = this.readState();
    const existing = state.grants[grantId];

    if (
      !existing ||
      existing.authorityId !== scope.authorityId ||
      existing.collectionId !== scope.collectionId ||
      existing.rootFolder !== scope.rootFolder
    ) {
      return false;
    }

    delete state.grants[grantId];
    this.writeStateAtomically(state);

    return true;
  }

  revokeByAuthority(authorityId: string): number {
    const normalizedAuthority = this.validateIdentifier(authorityId, 'authorityId');
    const state = this.readState();
    let removed = 0;

    for (const [grantId, record] of Object.entries(state.grants)) {
      if (record.authorityId === normalizedAuthority) {
        delete state.grants[grantId];
        removed += 1;
      }
    }

    if (removed > 0) {
      this.writeStateAtomically(state);
    }

    return removed;
  }

  listGrants(authorityId?: string): FilesAppGrantRecord[] {
    const state = this.readState();
    const normalizedAuthority = typeof authorityId === 'string' ? authorityId.trim() : undefined;
    const records: FilesAppGrantRecord[] = [];

    for (const record of Object.values(state.grants)) {
      if (normalizedAuthority !== undefined && record.authorityId !== normalizedAuthority) {
        continue;
      }

      records.push({ ...record });
    }

    records.sort((a, b) => b.updatedAt - a.updatedAt || a.grantId.localeCompare(b.grantId));

    return records;
  }

  private saveDecision(input: FilesAppGrantMutationInput, decision: FilesAppGrantDecision): FilesAppGrantRecord {
    const scope = this.validateScope(input.authorityId, input.collectionId, input.rootFolder);

    if (typeof input.manifestSha256 !== 'string' || !SHA256_HEX_RE.test(input.manifestSha256.trim())) {
      throw new Error('manifestSha256 must be a valid 64-character hex SHA-256 digest');
    }

    const manifestSha256 = input.manifestSha256.trim().toLowerCase();
    const appName = typeof input.appName === 'string' ? input.appName.trim() : '';
    const grantId = this.hashGrantScope(scope.authorityId, scope.collectionId, scope.rootFolder);
    const state = this.readState();
    const existing = state.grants[grantId];
    const timestamp = this.now();

    const preserveGrantedAt = Boolean(
      existing &&
      existing.decision === decision &&
      existing.manifestSha256 === manifestSha256,
    );

    const record: FilesAppGrantRecord = {
      grantId,
      authorityId:  scope.authorityId,
      collectionId: scope.collectionId,
      rootFolder:   scope.rootFolder,
      manifestSha256,
      decision,
      appName,
      grantedAt:    preserveGrantedAt && existing ? existing.grantedAt : timestamp,
      updatedAt:    timestamp,
    };

    state.grants[grantId] = record;
    this.writeStateAtomically(state);

    return { ...record };
  }

  private readState(): FilesAppGrantFilePayload {
    const empty: FilesAppGrantFilePayload = { schemaVersion: 1, grants: {} };

    let raw: string;

    try {
      raw = fs.readFileSync(this.storageFilePath, 'utf8');
    } catch {
      return empty;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(raw);
    } catch {
      return empty;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return empty;
    }

    const candidate = parsed as Record<string, unknown>;

    if (candidate.schemaVersion !== 1) {
      return empty;
    }

    if (!candidate.grants || typeof candidate.grants !== 'object' || Array.isArray(candidate.grants)) {
      return empty;
    }

    const validGrants: Record<string, FilesAppGrantRecord> = {};

    for (const [key, value] of Object.entries(candidate.grants as Record<string, unknown>)) {
      const record = this.validateStoredRecord(key, value);

      if (record) {
        validGrants[record.grantId] = record;
      }
    }

    return {
      schemaVersion: 1,
      grants:        validGrants,
    };
  }

  private validateStoredRecord(key: string, value: unknown): FilesAppGrantRecord | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }

    const rec = value as Record<string, unknown>;

    if (
      typeof rec.grantId !== 'string' ||
      typeof rec.authorityId !== 'string' ||
      typeof rec.collectionId !== 'string' ||
      typeof rec.rootFolder !== 'string' ||
      typeof rec.manifestSha256 !== 'string' ||
      typeof rec.appName !== 'string' ||
      typeof rec.grantedAt !== 'number' ||
      typeof rec.updatedAt !== 'number' ||
      !Number.isFinite(rec.grantedAt) ||
      !Number.isFinite(rec.updatedAt)
    ) {
      return null;
    }

    if (rec.decision !== 'allow' && rec.decision !== 'deny') {
      return null;
    }

    const scope = this.tryValidateScope(rec.authorityId, rec.collectionId, rec.rootFolder);

    if (!scope || !SHA256_HEX_RE.test(rec.manifestSha256)) {
      return null;
    }

    const expectedGrantId = this.hashGrantScope(scope.authorityId, scope.collectionId, scope.rootFolder);

    if (rec.grantId !== expectedGrantId || key !== expectedGrantId) {
      return null;
    }

    return {
      grantId:        expectedGrantId,
      authorityId:    scope.authorityId,
      collectionId:   scope.collectionId,
      rootFolder:     scope.rootFolder,
      manifestSha256: rec.manifestSha256.toLowerCase(),
      decision:       rec.decision,
      appName:        rec.appName,
      grantedAt:      rec.grantedAt,
      updatedAt:      rec.updatedAt,
    };
  }

  private writeStateAtomically(state: FilesAppGrantFilePayload): void {
    const dir = path.dirname(this.storageFilePath);

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const tempPath = `${ this.storageFilePath }.${ process.pid }.${ randomBytes(6).toString('hex') }.tmp`;
    const serialized = `${ JSON.stringify(state, null, 2) }\n`;

    let fd: number | null = null;

    try {
      fd = fs.openSync(tempPath, 'wx', 0o600);
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tempPath, this.storageFilePath);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close errors during cleanup
        }
      }

      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore unlink errors during cleanup
      }

      throw err;
    }
  }

  private validateIdentifier(value: string, fieldName: string): string {
    if (typeof value !== 'string') {
      throw new Error(`${ fieldName } must be a non-empty string`);
    }

    const trimmed = value.trim();

    if (!trimmed || trimmed.includes('\0')) {
      throw new Error(`${ fieldName } must be a non-empty string without NUL bytes`);
    }

    return trimmed;
  }

  private validateScope(
    authorityId: string,
    collectionId: string,
    rootFolder: string,
  ): { authorityId: string; collectionId: string; rootFolder: string } {
    const normalizedAuthority = this.validateIdentifier(authorityId, 'authorityId');
    const normalizedCollection = this.validateIdentifier(collectionId, 'collectionId');
    const rootCheck = this.pathPolicy.validateRootFolder(rootFolder);

    if (!rootCheck.ok) {
      throw new Error(rootCheck.error);
    }

    return {
      authorityId:  normalizedAuthority,
      collectionId: normalizedCollection,
      rootFolder:   rootCheck.rootFolder,
    };
  }

  private tryValidateScope(
    authorityId: string,
    collectionId: string,
    rootFolder: string,
  ): { authorityId: string; collectionId: string; rootFolder: string } | null {
    try {
      return this.validateScope(authorityId, collectionId, rootFolder);
    } catch {
      return null;
    }
  }

  private hashGrantScope(authorityId: string, collectionId: string, normalizedRoot: string): string {
    return createHash('sha256')
      .update(`${ authorityId }\0${ collectionId }\0${ normalizedRoot }`)
      .digest('hex')
      .slice(0, 16);
  }
}
