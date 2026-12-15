// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { ConversationDiagnosticLogPath } from '../agent/services/ConversationDiagnosticLogPath';
import {
  APPLICATION_DIAGNOSTIC_LOG_NAMES,
  CONVERSATION_DIAGNOSTIC_LOG_NAMES,
  DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY,
} from './DiagnosticLogFileWriter';
import { ProcessDiagnosticLogPathSafety, type DiagnosticLogPathSafety } from './DiagnosticLogPathSafety';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIB = 1024 * 1024;

export type DiagnosticLogExpiryCategory = 'conversation' | 'application';

export interface DiagnosticLogCategoryRetentionPolicy {
  readonly maxAgeMs: number;
  readonly maxBytes: number;
}

export interface DiagnosticLogRetentionPolicy {
  readonly conversation: DiagnosticLogCategoryRetentionPolicy;
  readonly application: DiagnosticLogCategoryRetentionPolicy;
}

export const DEFAULT_DIAGNOSTIC_LOG_RETENTION_POLICY: DiagnosticLogRetentionPolicy = Object.freeze({
  conversation: Object.freeze({ maxAgeMs: 7 * DAY_MS, maxBytes: 256 * MIB }),
  application: Object.freeze({ maxAgeMs: 14 * DAY_MS, maxBytes: 512 * MIB }),
});

export interface DiagnosticLogExpiryRequest {
  /** True reports the same candidates and byte count without changing the filesystem. */
  readonly dryRun: boolean;
  /** Re-evaluated immediately before each unlink/rmdir so disable and cancellation stop mutations. */
  readonly enabled: () => boolean | Promise<boolean>;
  /** Optional per-pass typed policy, useful when storage settings change at runtime. */
  readonly policy?: DiagnosticLogRetentionPolicy;
}

export interface DiagnosticLogExpiryReceipt {
  status: 'completed' | 'dry-run' | 'skipped' | 'blocked';
  bytesFreed: number;
  notes: string[];
}

export interface DiagnosticLogExpiryLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface DiagnosticLogExpiryDependencies {
  readonly logger: DiagnosticLogExpiryLogger;
  readonly policy?: DiagnosticLogRetentionPolicy;
  readonly fileSystem?: typeof fs;
  readonly pathSafety?: DiagnosticLogPathSafety;
  readonly now?: () => number;
}

/** Separate allowlisted roots for application logs and Sulla conversation diagnostics. */
export interface DiagnosticLogExpiryRoots {
  readonly application: string;
  readonly conversation: string;
}

interface DiagnosticLogFileIdentity {
  readonly category: DiagnosticLogExpiryCategory;
  readonly rootDirectory: string;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly modifiedAtMs: number;
  readonly device: number;
  readonly inode: number;
  /** Unknown liveness is protected too, but is reported separately from known open writers. */
  readonly liveness: boolean | undefined;
  readonly segmentDirectory?: string;
}

interface DiagnosticLogInventory {
  readonly files: DiagnosticLogFileIdentity[];
  readonly complete: boolean;
  readonly notes: string[];
}

/**
 * S5 expiry port. It only considers explicitly named diagnostic files and their
 * owned segment directories; transcripts, indexes and other logs are excluded.
 * The runner supplies `enabled` per pass so each filesystem mutation is gated
 * by current policy and cancellation state.
 */
export class DiagnosticLogExpiryTask {
  private readonly roots: Readonly<Record<DiagnosticLogExpiryCategory, string>>;
  private readonly fileSystem: typeof fs;
  private readonly pathSafety: DiagnosticLogPathSafety;
  private readonly policy: DiagnosticLogRetentionPolicy;
  private readonly now: () => number;
  private readonly logger: DiagnosticLogExpiryLogger;

  constructor(roots: DiagnosticLogExpiryRoots, dependencies: DiagnosticLogExpiryDependencies) {
    this.roots = Object.freeze({
      application: path.resolve(roots.application),
      conversation: path.resolve(roots.conversation),
    });
    this.fileSystem = dependencies.fileSystem ?? fs;
    this.pathSafety = dependencies.pathSafety ?? new ProcessDiagnosticLogPathSafety(this.fileSystem);
    this.policy = this.copyAndValidatePolicy(dependencies.policy ?? DEFAULT_DIAGNOSTIC_LOG_RETENTION_POLICY);
    this.now = dependencies.now ?? Date.now;
    this.logger = dependencies.logger;
  }

  async expire(request: DiagnosticLogExpiryRequest): Promise<DiagnosticLogExpiryReceipt> {
    if (!await this.isEnabled(request)) return this.receipt('skipped', 0, ['disabled-or-cancelled']);
    const startedAt = this.now();
    if (!Number.isFinite(startedAt)) return this.receipt('blocked', 0, ['clock-unavailable']);
    let policy: DiagnosticLogRetentionPolicy;
    try { policy = request.policy ? this.copyAndValidatePolicy(request.policy) : this.policy } catch {
      return this.receipt('blocked', 0, ['invalid-policy']);
    }

    let bytesFreed = 0;
    const notes: string[] = [];
    let blocked = false;
    for (const category of ['conversation', 'application'] as const) {
      if (!await this.isEnabled(request)) return this.receipt('blocked', bytesFreed, [...notes, 'disabled-or-cancelled']);
      let inventory: DiagnosticLogInventory;
      try { inventory = this.inspectCategory(category, this.roots[category]) } catch {
        blocked = true;
        notes.push(`${ category }:inventory-failed`);
        continue;
      }
      notes.push(...inventory.notes);
      if (!inventory.complete) {
        blocked = true;
        continue;
      }
      const result = await this.expireCategory(category, inventory.files, policy[category], startedAt, request);
      bytesFreed += result.bytesFreed;
      notes.push(...result.notes);
      if (!Number.isSafeInteger(bytesFreed)) return this.receipt('blocked', 0, [...notes, 'size-overflow']);
      if (result.blocked) blocked = true;
      if (!await this.isEnabled(request)) return this.receipt('blocked', bytesFreed, [...notes, 'disabled-or-cancelled']);
    }

    const status = blocked ? 'blocked' : request.dryRun ? 'dry-run' : 'completed';
    return this.receipt(status, bytesFreed, notes);
  }

  private expireCategory(
    category: DiagnosticLogExpiryCategory,
    files: readonly DiagnosticLogFileIdentity[],
    policy: DiagnosticLogCategoryRetentionPolicy,
    now: number,
    request: DiagnosticLogExpiryRequest,
  ): Promise<{ bytesFreed: number; notes: string[]; blocked: boolean }> {
    const notes: string[] = [];
    let usedBytes = 0;
    for (const file of files) {
      usedBytes += file.sizeBytes;
      if (!Number.isSafeInteger(usedBytes)) return { bytesFreed: 0, notes: [`${ category }:size-overflow`], blocked: true };
    }

    const eligible = files.filter(file => file.liveness === false).slice().sort((left, right) =>
      left.modifiedAtMs - right.modifiedAtMs || left.relativePath.localeCompare(right.relativePath));
    const knownOpenCount = files.filter(file => file.liveness === true).length;
    const initialUnknownLivenessCount = files.filter(file => file.liveness === undefined).length;
    if (initialUnknownLivenessCount > 0) notes.push(`${ category }:open-status-unknown=${ initialUnknownLivenessCount }`);
    const cutoff = now - policy.maxAgeMs;
    if (!Number.isFinite(cutoff)) return { bytesFreed: 0, notes: [`${ category }:invalid-cutoff`], blocked: true };

    const selected = new Set<string>();
    let projectedBytes = usedBytes;
    for (const file of eligible) {
      if (file.modifiedAtMs > cutoff) continue;
      selected.add(file.absolutePath);
      projectedBytes -= file.sizeBytes;
    }
    if (projectedBytes > policy.maxBytes) {
      for (const file of eligible) {
        if (selected.has(file.absolutePath)) continue;
        selected.add(file.absolutePath);
        projectedBytes -= file.sizeBytes;
        if (projectedBytes <= policy.maxBytes) break;
      }
    }

    const candidates = eligible.filter(file => selected.has(file.absolutePath));
    if (request.dryRun) {
      const plannedBytes = candidates.reduce((total, file) => total + file.sizeBytes, 0);
      if (plannedBytes > 0) notes.push(`${ category }:would-expire=${ candidates.length }`);
      if (usedBytes - plannedBytes > policy.maxBytes) {
        notes.push(`${ category }:hard-cap-unavailable:live-open=${ knownOpenCount }:unknown-liveness=${ initialUnknownLivenessCount }`);
      }
      return { bytesFreed: plannedBytes, notes, blocked: usedBytes - plannedBytes > policy.maxBytes };
    }

    let bytesFreed = 0;
    let skippedChanged = 0;
    let liveWriters = knownOpenCount;
    let unknownLivenessCount = initialUnknownLivenessCount;
    for (const candidate of candidates) {
      const current = this.revalidate(candidate);
      if (current === 'open') {
        liveWriters += 1;
        skippedChanged += 1;
        continue;
      }
      if (current === 'unknown') {
        unknownLivenessCount += 1;
        skippedChanged += 1;
        continue;
      }
      if (current !== 'safe') {
        skippedChanged += 1;
        continue;
      }
      // No await or additional inspection may occur between this guard and unlink.
      if (!await this.isEnabled(request)) return { bytesFreed, notes: [...notes, 'disabled-or-cancelled'], blocked: true };
      try {
        this.fileSystem.unlinkSync(candidate.absolutePath);
      } catch {
        skippedChanged += 1;
        continue;
      }
      bytesFreed += candidate.sizeBytes;
      if (!Number.isSafeInteger(bytesFreed)) return { bytesFreed: 0, notes: [...notes, 'size-overflow'], blocked: true };
      this.auditExpiry(candidate);
      if (candidate.segmentDirectory) {
        const segmentDirectoryResult = await this.removeEmptyDirectory(candidate.rootDirectory, candidate.segmentDirectory, request);
        if (segmentDirectoryResult === 'disabled') {
          return { bytesFreed, notes: [...notes, 'disabled-or-cancelled'], blocked: true };
        }
        const topicDirectory = path.dirname(candidate.segmentDirectory);
        const topicDirectoryResult = await this.removeEmptyDirectory(candidate.rootDirectory, topicDirectory, request);
        if (topicDirectoryResult === 'disabled') {
          return { bytesFreed, notes: [...notes, 'disabled-or-cancelled'], blocked: true };
        }
      }
    }

    const remainingBytes = usedBytes - bytesFreed;
    if (skippedChanged > 0) notes.push(`${ category }:changed-or-open=${ skippedChanged }`);
    if (bytesFreed > 0) notes.push(`${ category }:expired=${ candidates.length - skippedChanged }`);
    const overBudget = remainingBytes > policy.maxBytes;
    if (overBudget) {
      notes.push(`${ category }:hard-cap-unavailable:live-open=${ liveWriters }:unknown-liveness=${ unknownLivenessCount }:changed=${ skippedChanged }`);
      return { bytesFreed, notes, blocked: true };
    }
    return { bytesFreed, notes, blocked: skippedChanged > 0 && liveWriters > 0 };
  }

  private inspectCategory(category: DiagnosticLogExpiryCategory, rootDirectory: string): DiagnosticLogInventory {
    const files: DiagnosticLogFileIdentity[] = [];
    const notes: string[] = [];
    const rootStat = this.directoryStat(rootDirectory, rootDirectory);
    if (!rootStat) {
      try {
        this.fileSystem.lstatSync(rootDirectory);
        return { files, complete: false, notes: [`${ category }:unsafe-log-root`] };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { files, complete: true, notes };
        return { files, complete: false, notes: [`${ category }:log-root-unavailable`] };
      }
    }

    let complete = true;
    let names: string[];
    try {
      names = this.fileSystem.readdirSync(rootDirectory).sort();
    } catch {
      return { files, complete: false, notes: [`${ category }:log-root-unavailable`] };
    }

    for (const name of names) {
      const absolutePath = path.join(rootDirectory, name);
      if (name === DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY) {
        const segmentResult = this.inspectSegments(category, rootDirectory, absolutePath);
        files.push(...segmentResult.files);
        notes.push(...segmentResult.notes);
        complete = complete && segmentResult.complete;
        continue;
      }
      if (!this.isDiagnosticFilename(name, category)) continue;
      const result = this.inspectFile(category, rootDirectory, absolutePath);
      if (result.file) files.push(result.file);
      if (result.note) notes.push(`${ category }:${ result.note }`);
      if (!result.complete) complete = false;
    }
    return { files, complete, notes };
  }

  private inspectSegments(category: DiagnosticLogExpiryCategory, rootDirectory: string, segmentsRoot: string): DiagnosticLogInventory {
    const files: DiagnosticLogFileIdentity[] = [];
    const notes: string[] = [];
    const rootStat = this.directoryStat(rootDirectory, segmentsRoot);
    if (!rootStat) {
      try {
        this.fileSystem.lstatSync(segmentsRoot);
        return { files, complete: false, notes: [`${ category }:unsafe-segment-root`] };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { files, complete: true, notes };
        return { files, complete: false, notes: [`${ category }:segment-root-unavailable`] };
      }
    }

    let complete = true;
    let topicNames: string[];
    try { topicNames = this.fileSystem.readdirSync(segmentsRoot).sort() } catch {
      return { files, complete: false, notes: [`${ category }:segment-root-unavailable`] };
    }
    for (const topicName of topicNames) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(topicName)
        || !this.isDiagnosticFilename(`${ topicName }.log`, category)) continue;
      const topicDirectory = path.join(segmentsRoot, topicName);
      if (!this.directoryStat(rootDirectory, topicDirectory)) {
        notes.push(`${ category }:unowned-topic-directory`);
        continue;
      }
      let segmentNames: string[];
      try { segmentNames = this.fileSystem.readdirSync(topicDirectory).sort() } catch {
        complete = false;
        notes.push(`${ category }:topic-directory-unavailable`);
        continue;
      }
      for (const segmentName of segmentNames) {
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[A-Za-z0-9-]{8,80}$/.test(segmentName)) continue;
        const segmentDirectory = path.join(topicDirectory, segmentName);
        if (!this.directoryStat(rootDirectory, segmentDirectory)) {
          notes.push(`${ category }:unowned-segment-directory`);
          continue;
        }
        let entries: string[];
        try { entries = this.fileSystem.readdirSync(segmentDirectory).sort() } catch {
          complete = false;
          notes.push(`${ category }:segment-unavailable`);
          continue;
        }
        if (entries.length !== 1) {
          if (entries.length > 0) notes.push(`${ category }:unowned-segment-contents`);
          continue;
        }
        const filename = entries[0];
        if (path.basename(filename) !== filename || !this.isDiagnosticFilename(filename, category)
          || path.basename(filename, '.log') !== topicName) continue;
        const result = this.inspectFile(category, rootDirectory, path.join(segmentDirectory, filename), segmentDirectory);
        if (result.file) files.push(result.file);
        if (result.note) notes.push(`${ category }:${ result.note }`);
        if (!result.complete) complete = false;
      }
    }
    return { files, complete, notes };
  }

  private inspectFile(
    category: DiagnosticLogExpiryCategory,
    rootDirectory: string,
    absolutePath: string,
    segmentDirectory?: string,
  ): { file?: DiagnosticLogFileIdentity; complete: boolean; note?: string } {
    const resolved = path.resolve(absolutePath);
    const relativePath = path.relative(rootDirectory, resolved);
    if (relativePath === '..' || relativePath.startsWith(`..${ path.sep }`) || path.isAbsolute(relativePath)) {
      return { complete: false, note: 'unsafe-path' };
    }
    if (!this.isSafePath(rootDirectory, resolved)) return { complete: false, note: 'mounted-or-unknown-path' };
    let stat: fs.Stats;
    try { stat = this.fileSystem.lstatSync(resolved) } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' ? { complete: true } : { complete: false, note: 'file-unavailable' };
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 0) {
      return { complete: false, note: 'unsafe-file' };
    }
    let liveness: boolean | undefined;
    try { liveness = this.pathSafety.hasOpenDescriptor(resolved) } catch { liveness = undefined }
    const file: DiagnosticLogFileIdentity = {
      category,
      rootDirectory,
      absolutePath: resolved,
      relativePath: path.relative(rootDirectory, resolved),
      sizeBytes: stat.size,
      modifiedAtMs: stat.mtimeMs,
      device: stat.dev,
      inode: stat.ino,
      liveness,
      ...(segmentDirectory ? { segmentDirectory } : {}),
    };
    return { file, complete: true };
  }

  private revalidate(candidate: DiagnosticLogFileIdentity): 'safe' | 'open' | 'unknown' | 'changed' {
    if (!this.isSafePath(candidate.rootDirectory, candidate.absolutePath)) return 'changed';
    let liveness: boolean | undefined;
    try { liveness = this.pathSafety.hasOpenDescriptor(candidate.absolutePath, true) } catch { liveness = undefined }
    if (liveness === true) return 'open';
    if (liveness === undefined) return 'unknown';
    try {
      const current = this.fileSystem.lstatSync(candidate.absolutePath);
      return current.isFile() && !current.isSymbolicLink() && current.nlink === 1
        && current.dev === candidate.device && current.ino === candidate.inode
        && current.size === candidate.sizeBytes && current.mtimeMs === candidate.modifiedAtMs ? 'safe' : 'changed';
    } catch {
      return 'changed';
    }
  }

  private async removeEmptyDirectory(
    rootDirectory: string,
    directory: string,
    request: DiagnosticLogExpiryRequest,
  ): Promise<'removed' | 'unchanged' | 'disabled'> {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(`${ rootDirectory }${ path.sep }`) || !this.directoryStat(rootDirectory, resolved)) return 'unchanged';
    let entries: string[];
    try { entries = this.fileSystem.readdirSync(resolved) } catch { return 'unchanged' }
    if (entries.length !== 0 || !this.isSafePath(rootDirectory, resolved)) return 'unchanged';
    if (!await this.isEnabled(request)) return 'disabled';
    try { this.fileSystem.rmdirSync(resolved); return 'removed' } catch { return 'unchanged' }
  }

  private directoryStat(rootDirectory: string, directory: string): fs.Stats | undefined {
    const resolved = path.resolve(directory);
    if (resolved !== rootDirectory && !resolved.startsWith(`${ rootDirectory }${ path.sep }`)) return undefined;
    if (!this.isSafePath(rootDirectory, resolved)) return undefined;
    try {
      const stat = this.fileSystem.lstatSync(resolved);
      return stat.isDirectory() && !stat.isSymbolicLink() ? stat : undefined;
    } catch { return undefined }
  }

  private isDiagnosticFilename(filename: string, category: DiagnosticLogExpiryCategory): boolean {
    const legacyBackup = filename.match(/^(.*)\.(\d+)\.log$/);
    const canonicalName = legacyBackup ? `${ legacyBackup[1] }.log` : filename;
    if (category === 'application') {
      return APPLICATION_DIAGNOSTIC_LOG_NAMES.includes(canonicalName as (typeof APPLICATION_DIAGNOSTIC_LOG_NAMES)[number]);
    }
    return CONVERSATION_DIAGNOSTIC_LOG_NAMES.includes(canonicalName as (typeof CONVERSATION_DIAGNOSTIC_LOG_NAMES)[number])
      || ConversationDiagnosticLogPath.isDiagnosticFilename(canonicalName);
  }

  private isSafePath(rootDirectory: string, candidatePath: string): boolean {
    try { return this.pathSafety.isMountedPath(rootDirectory, candidatePath) === false } catch { return false }
  }

  private async isEnabled(request: DiagnosticLogExpiryRequest): Promise<boolean> {
    try { return await request.enabled() } catch { return false }
  }

  private copyAndValidatePolicy(policy: DiagnosticLogRetentionPolicy): DiagnosticLogRetentionPolicy {
    const copy: DiagnosticLogRetentionPolicy = {
      conversation: Object.freeze({ ...policy.conversation }),
      application: Object.freeze({ ...policy.application }),
    };
    for (const category of ['conversation', 'application'] as const) {
      const item = copy[category];
      if (!Number.isSafeInteger(item.maxAgeMs) || item.maxAgeMs < 0
        || !Number.isSafeInteger(item.maxBytes) || item.maxBytes < 0) {
        throw new Error(`Invalid diagnostic log retention policy: ${ category }`);
      }
    }
    return Object.freeze(copy);
  }

  private auditExpiry(candidate: DiagnosticLogFileIdentity): void {
    try {
      this.logger.info(`[diagnostic-log-expiry] category=${ candidate.category } path=${ candidate.relativePath } bytes=${ candidate.sizeBytes }`);
    } catch {
      try { this.logger.warn(`[diagnostic-log-expiry] audit-failed path=${ candidate.relativePath } bytes=${ candidate.sizeBytes }`) } catch { /* logger failure must not restore expired data */ }
    }
  }

  private receipt(status: DiagnosticLogExpiryReceipt['status'], bytesFreed: number, notes: string[]): DiagnosticLogExpiryReceipt {
    return { status, bytesFreed: Math.max(0, Math.trunc(bytesFreed) || 0), notes: notes.slice(0, 40) };
  }
}
