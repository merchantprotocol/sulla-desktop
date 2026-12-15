// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { SavedWorkspaceLookup } from '@pkg/agent/services/AgentWorkspaceRestoreTypes';

import type {
  SavedWorkspaceBundle,
  SavedWorkspaceReason,
  SavedWorkspaceRecord,
  SavedWorkspaceRecordWriter,
} from './AgentWorkspaceSaveTypes';

export const AGENT_WORKSPACE_SAVE_RECORD_DIRECTORY = 'agent-workspace-save-records';

const REASONS: readonly SavedWorkspaceReason[] = ['parked', 'finished', 'stopped', 'failed', 'low-disk'];

/**
 * One atomic JSON file per persistence hash under Electron userData — the same
 * durable Mac-side directory the prune pass already uses for its result file
 * and lock. It lives outside the guest `/conversations/<hash>` tree that gets
 * deleted, survives VM resets and app restarts, and is readable from main
 * without the VM running. A restored record is renamed aside (kept for audit)
 * so `find` stops returning it. Bundles of work that could not be pushed live
 * beside it in `<hash>/` (see AgentWorkspaceBundleArchive) and are never
 * deleted here.
 */
export class AgentWorkspaceSaveRecordStore implements SavedWorkspaceLookup, SavedWorkspaceRecordWriter {
  private static readonly HASH_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

  constructor(
    private readonly directory: string,
    private readonly now: () => number = Date.now,
  ) {}

  async write(record: SavedWorkspaceRecord): Promise<void> {
    if (!AgentWorkspaceSaveRecordStore.isRecord(record)) throw new Error('Refusing to write an invalid saved-workspace record');
    const target = this.recordPath(record.persistenceHash);
    const temporary = `${ target }.${ process.pid }.${ this.now() }.tmp`;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, JSON.stringify(record), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, target);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  async find(persistenceHash: string): Promise<SavedWorkspaceRecord | null> {
    if (!AgentWorkspaceSaveRecordStore.HASH_PATTERN.test(persistenceHash)) return null;
    try {
      const decoded: unknown = JSON.parse(await readFile(this.recordPath(persistenceHash), 'utf8'));
      if (!AgentWorkspaceSaveRecordStore.isRecord(decoded) || decoded.persistenceHash !== persistenceHash) return null;
      return decoded;
    } catch {
      return null;
    }
  }

  async markRestored(persistenceHash: string): Promise<void> {
    if (!AgentWorkspaceSaveRecordStore.HASH_PATTERN.test(persistenceHash)) return;
    const archived = path.join(this.directory, `${ persistenceHash }.restored-${ this.now() }.json`);
    await rename(this.recordPath(persistenceHash), archived).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }

  private recordPath(persistenceHash: string): string {
    if (!AgentWorkspaceSaveRecordStore.HASH_PATTERN.test(persistenceHash)) throw new Error('Invalid persistence hash');
    return path.join(this.directory, `${ persistenceHash }.json`);
  }

  static isRecord(value: unknown): value is SavedWorkspaceRecord {
    if (!value || typeof value !== 'object') return false;
    const record = value as Partial<SavedWorkspaceRecord>;
    if (typeof record.persistenceHash !== 'string' || !AgentWorkspaceSaveRecordStore.HASH_PATTERN.test(record.persistenceHash)) return false;
    if (record.kind !== 'delegated' && record.kind !== 'conversation') return false;
    if (typeof record.savedAt !== 'string' || !REASONS.includes(record.reason as SavedWorkspaceReason)) return false;
    if (!Array.isArray(record.repos)) return false;

    if (record.bundles !== undefined && (!Array.isArray(record.bundles) || !record.bundles.every(AgentWorkspaceSaveRecordStore.isBundle))) return false;

    return record.repos.every(repo => !!repo && typeof repo.relativePath === 'string' && typeof repo.remoteUrl === 'string' &&
      typeof repo.branch === 'string' && typeof repo.head === 'string' &&
      (repo.wipCommit === undefined || typeof repo.wipCommit === 'string') &&
      (repo.absolutePath === undefined || AgentWorkspaceSaveRecordStore.isSafeOriginalContainerPath(repo.absolutePath)));
  }

  private static isSafeOriginalContainerPath(value: unknown): value is string {
    if (typeof value !== 'string' || !path.posix.isAbsolute(value)) return false;
    const absolute = path.posix.resolve(value);
    return ['/home/sulla', '/tmp'].some(root => absolute.startsWith(root + '/'));
  }

  private static isBundle(value: unknown): value is SavedWorkspaceBundle {
    if (!value || typeof value !== 'object') return false;
    const bundle = value as Partial<SavedWorkspaceBundle>;
    return typeof bundle.relativePath === 'string' && typeof bundle.branch === 'string' && typeof bundle.head === 'string' &&
      (bundle.absolutePath === undefined || AgentWorkspaceSaveRecordStore.isSafeOriginalContainerPath(bundle.absolutePath)) &&
      typeof bundle.path === 'string' && path.isAbsolute(bundle.path) && typeof bundle.sha256 === 'string' &&
      typeof bundle.bytes === 'number' && Number.isSafeInteger(bundle.bytes) && bundle.bytes > 0 && typeof bundle.pushFailure === 'string';
  }
}
