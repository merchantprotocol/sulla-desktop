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
  DiagnosticLogPathLock,
} from './DiagnosticLogFileWriter';
import { ProcessDiagnosticLogPathSafety, type DiagnosticLogPathSafety } from './DiagnosticLogPathSafety';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIB = 1024 * 1024;
const LIVENESS_BATCH_SIZE = 32;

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
  readonly topicDirectory?: string;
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
      const rootDirectory = this.realpathRoot(this.roots[category]);
      if (!rootDirectory) {
        blocked = true;
        notes.push(`${ category }:log-root-unavailable`);
        continue;
      }
      try { inventory = this.inspectCategory(category, rootDirectory) } catch {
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

  private async expireCategory(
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

    const ordered = files.slice().sort((left, right) =>
      left.modifiedAtMs - right.modifiedAtMs || left.relativePath.localeCompare(right.relativePath));
    const cutoff = now - policy.maxAgeMs;
    if (!Number.isFinite(cutoff)) return { bytesFreed: 0, notes: [`${ category }:invalid-cutoff`], blocked: true };

    const selected = new Set<string>();
    let projectedBytes = usedBytes;
    for (const file of ordered) {
      if (file.modifiedAtMs > cutoff) continue;
      selected.add(file.absolutePath);
      projectedBytes -= file.sizeBytes;
    }
    if (projectedBytes > policy.maxBytes) {
      for (const file of ordered) {
        if (selected.has(file.absolutePath)) continue;
        selected.add(file.absolutePath);
        projectedBytes -= file.sizeBytes;
        if (projectedBytes <= policy.maxBytes) break;
      }
    }

    let checkedFiles = this.snapshotLiveness(files.filter(file => selected.has(file.absolutePath)));
    const totalDeletableBytes = (): number => checkedFiles.reduce(
      (total, file) => total + (file.liveness === false ? file.sizeBytes : 0), 0,
    );
    let nextIndex = 0;
    while (usedBytes - totalDeletableBytes() > policy.maxBytes) {
      while (nextIndex < ordered.length && selected.has(ordered[nextIndex].absolutePath)) nextIndex += 1;
      if (nextIndex >= ordered.length) break;
      const batch: DiagnosticLogFileIdentity[] = [];
      while (nextIndex < ordered.length && batch.length < LIVENESS_BATCH_SIZE) {
        const file = ordered[nextIndex++];
        if (selected.has(file.absolutePath)) continue;
        selected.add(file.absolutePath);
        batch.push(file);
      }
      const snapshot = this.snapshotLiveness(batch);
      checkedFiles = checkedFiles.concat(snapshot);
    }

    const candidates = checkedFiles.filter(file => file.liveness === false);
    const knownOpenCount = checkedFiles.filter(file => file.liveness === true).length;
    const initialUnknownLivenessCount = checkedFiles.filter(file => file.liveness === undefined).length;
    if (initialUnknownLivenessCount > 0) notes.push(`${ category }:open-status-unknown=${ initialUnknownLivenessCount }`);
    if (request.dryRun) {
      const plannedBytes = candidates.reduce((total, file) => total + file.sizeBytes, 0);
      if (plannedBytes > 0) notes.push(`${ category }:would-expire=${ candidates.length }`);
      if (usedBytes - plannedBytes > policy.maxBytes) {
        notes.push(`${ category }:hard-cap-unavailable:live-open=${ knownOpenCount }:unknown-liveness=${ initialUnknownLivenessCount }`);
      }
      return {
        bytesFreed: plannedBytes,
        notes,
        blocked: usedBytes - plannedBytes > policy.maxBytes || initialUnknownLivenessCount > 0,
      };
    }

    let bytesFreed = 0;
    let skippedChanged = 0;
    let lockUnavailable = 0;
    let liveWriters = knownOpenCount;
    let unknownLivenessCount = initialUnknownLivenessCount;
    const directoryCleanup = new Map<string, { root: string; path: string; preserveActivePath?: string }>();
    for (let start = 0; start < candidates.length; start += LIVENESS_BATCH_SIZE) {
      const batch = candidates.slice(start, start + LIVENESS_BATCH_SIZE);
      // One fresh process/lsof snapshot per bounded batch, after the async gate
      // and before any identity/liveness checks or unlink in that batch.
      if (!await this.isEnabled(request)) return { bytesFreed, notes: [...notes, 'disabled-or-cancelled'], blocked: true };
      if (!this.refreshLivenessSnapshots(batch)) {
        unknownLivenessCount += batch.length;
        skippedChanged += batch.length;
        continue;
      }
      for (const candidate of batch) {
        const lock = new DiagnosticLogPathLock(candidate.absolutePath, this.fileSystem);
        let acquired: boolean;
        try { acquired = lock.acquire() } catch { acquired = false }
        if (!acquired) {
          lockUnavailable += 1;
          skippedChanged += 1;
          continue;
        }
        let deleted = false;
        try {
          // Enabled was awaited before the batch; no await occurs between this
          // final synchronous path/inode/liveness validation and unlink.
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
          try { this.fileSystem.unlinkSync(candidate.absolutePath); deleted = true } catch {
            skippedChanged += 1;
          }
        } finally { lock.release() }
        if (!deleted) continue;
        bytesFreed += candidate.sizeBytes;
        if (!Number.isSafeInteger(bytesFreed)) return { bytesFreed: 0, notes: [...notes, 'size-overflow'], blocked: true };
        this.auditExpiry(candidate);
        if (candidate.segmentDirectory) {
          directoryCleanup.set(candidate.segmentDirectory, {
            root: candidate.rootDirectory,
            path: candidate.segmentDirectory,
          });
        }
        if (candidate.topicDirectory) {
          directoryCleanup.set(candidate.topicDirectory, {
            root: candidate.rootDirectory,
            path: candidate.topicDirectory,
            preserveActivePath: path.join(candidate.rootDirectory, `${ path.basename(candidate.topicDirectory) }.log`),
          });
        }
      }
      // Directory cleanup has its own enabled-before-sync-check-and-rmdir guard.
      for (const cleanup of directoryCleanup.values()) {
        const result = await this.removeEmptyDirectory(cleanup.root, cleanup.path, request, cleanup.preserveActivePath);
        if (result === 'disabled') return { bytesFreed, notes: [...notes, 'disabled-or-cancelled'], blocked: true };
      }
      directoryCleanup.clear();
    }

    const remainingBytes = usedBytes - bytesFreed;
    if (skippedChanged > 0) notes.push(`${ category }:changed-or-open=${ skippedChanged }`);
    if (lockUnavailable > 0) notes.push(`${ category }:writer-lock-unavailable=${ lockUnavailable }`);
    if (bytesFreed > 0) notes.push(`${ category }:expired=${ candidates.length - skippedChanged }`);
    const overBudget = remainingBytes > policy.maxBytes;
    if (overBudget) {
      notes.push(`${ category }:hard-cap-unavailable:live-open=${ liveWriters }:unknown-liveness=${ unknownLivenessCount }:changed=${ skippedChanged }`);
      return { bytesFreed, notes, blocked: true };
    }
    return { bytesFreed, notes, blocked: lockUnavailable > 0 || skippedChanged > 0 || unknownLivenessCount > 0 };
  }

  /** Collect one bounded process/lsof snapshot per path batch, not per file. */
  private snapshotLiveness(files: readonly DiagnosticLogFileIdentity[]): DiagnosticLogFileIdentity[] {
    const result: DiagnosticLogFileIdentity[] = [];
    for (let start = 0; start < files.length; start += LIVENESS_BATCH_SIZE) {
      const batch = files.slice(start, start + LIVENESS_BATCH_SIZE);
      const complete = this.refreshLivenessSnapshots(batch);
      for (const file of batch) {
        let liveness: boolean | undefined;
        if (complete) {
          try { liveness = this.pathSafety.hasOpenDescriptor(file.absolutePath) } catch { liveness = undefined }
        }
        result.push({ ...file, liveness });
      }
    }
    return result;
  }

  private realpathRoot(rootDirectory: string): string | undefined {
    try { return this.fileSystem.realpathSync(rootDirectory) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return rootDirectory;
      return undefined;
    }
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
    const uniqueFiles = new Map(files.map(file => [file.absolutePath, file]));
    return { files: [...uniqueFiles.values()], complete, notes };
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
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(topicName)) {
        complete = false;
        notes.push(`${ category }:unowned-topic-directory`);
        continue;
      }
      if (!this.isDiagnosticFilename(`${ topicName }.log`, category)) {
        complete = false;
        notes.push(`${ category }:unowned-topic-directory`);
        continue;
      }
      const topicDirectory = path.join(segmentsRoot, topicName);
      if (!this.directoryStat(rootDirectory, topicDirectory)) {
        complete = false;
        notes.push(`${ category }:unowned-topic-directory`);
        continue;
      }

      // A writer-created topic directory is the ownership marker for both its
      // active file and every segment, including topics outside legacy lists.
      const activeResult = this.inspectFile(
        category, rootDirectory, path.join(rootDirectory, `${ topicName }.log`), undefined, topicDirectory,
      );
      if (activeResult.file) files.push(activeResult.file);
      if (activeResult.note) notes.push(`${ category }:${ activeResult.note }`);
      if (!activeResult.complete) complete = false;

      let segmentNames: string[];
      try { segmentNames = this.fileSystem.readdirSync(topicDirectory).sort() } catch {
        complete = false;
        notes.push(`${ category }:topic-directory-unavailable`);
        continue;
      }
      for (const segmentName of segmentNames) {
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[A-Za-z0-9-]{8,80}$/.test(segmentName)) {
          complete = false;
          notes.push(`${ category }:unowned-segment-directory`);
          continue;
        }
        const segmentDirectory = path.join(topicDirectory, segmentName);
        if (!this.directoryStat(rootDirectory, segmentDirectory)) {
          complete = false;
          notes.push(`${ category }:unowned-segment-directory`);
          continue;
        }
        let entries: string[];
        try { entries = this.fileSystem.readdirSync(segmentDirectory).sort() } catch {
          complete = false;
          notes.push(`${ category }:segment-unavailable`);
          continue;
        }
        if (entries.length !== 1 || entries[0] !== `${ topicName }.log`) {
          complete = false;
          notes.push(`${ category }:unowned-segment-contents`);
          continue;
        }
        const result = this.inspectFile(
          category, rootDirectory, path.join(segmentDirectory, entries[0]), segmentDirectory, topicDirectory,
        );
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
    topicDirectory?: string,
  ): { file?: DiagnosticLogFileIdentity; complete: boolean; note?: string } {
    const resolved = path.resolve(absolutePath);
    const relativePath = path.relative(rootDirectory, resolved);
    if (relativePath === '..' || relativePath.startsWith(`..${ path.sep }`) || path.isAbsolute(relativePath)) {
      return { complete: false, note: 'unsafe-path' };
    }
    let stat: fs.Stats;
    try { stat = this.fileSystem.lstatSync(resolved) } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' ? { complete: true } : { complete: false, note: 'file-unavailable' };
    }
    if (!this.isSafePath(rootDirectory, resolved)) return { complete: false, note: 'mounted-or-unknown-path' };
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 0) {
      return { complete: false, note: 'unsafe-file' };
    }
    const file: DiagnosticLogFileIdentity = {
      category,
      rootDirectory,
      absolutePath: resolved,
      relativePath: path.relative(rootDirectory, resolved),
      sizeBytes: stat.size,
      modifiedAtMs: stat.mtimeMs,
      device: stat.dev,
      inode: stat.ino,
      // Filled by one bounded snapshot per batch after inventory is complete.
      liveness: undefined,
      ...(segmentDirectory ? { segmentDirectory } : {}),
      ...(topicDirectory ? { topicDirectory } : {}),
    };
    return { file, complete: true };
  }

  private refreshLivenessSnapshots(files: readonly DiagnosticLogFileIdentity[]): boolean {
    const paths = files.map(file => file.absolutePath);
    const refresh = this.pathSafety.refreshOpenDescriptorSnapshots;
    if (refresh) {
      try { return refresh.call(this.pathSafety, paths) === true } catch { return false }
    }
    // Compatibility for injected safety ports without batch support: refresh
    // one representative per writer-owned scope, then read every candidate
    // from that snapshot. Never trigger a full scan once per candidate.
    const pathsByScope = new Map<string, string>();
    for (const filePath of paths) {
      const marker = `${ path.sep }${ DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY }${ path.sep }`;
      const markerIndex = filePath.lastIndexOf(marker);
      const scopeRoot = markerIndex >= 0
        ? path.join(filePath.slice(0, markerIndex), DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY)
        : path.dirname(filePath);
      if (!pathsByScope.has(scopeRoot)) pathsByScope.set(scopeRoot, filePath);
    }
    for (const filePath of pathsByScope.values()) {
      let liveness: boolean | undefined;
      try { liveness = this.pathSafety.hasOpenDescriptor(filePath, true) } catch { liveness = undefined }
      if (liveness === undefined) return false;
    }
    return true;
  }

  private revalidate(candidate: DiagnosticLogFileIdentity): 'safe' | 'open' | 'unknown' | 'changed' {
    if (!this.isSafePath(candidate.rootDirectory, candidate.absolutePath)) return 'changed';
    let liveness: boolean | undefined;
    try { liveness = this.pathSafety.hasOpenDescriptor(candidate.absolutePath) } catch { liveness = undefined }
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
    preserveActivePath?: string,
  ): Promise<'removed' | 'unchanged' | 'disabled'> {
    if (!await this.isEnabled(request)) return 'disabled';
    const resolvedRoot = path.resolve(rootDirectory);
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(`${ resolvedRoot }${ path.sep }`) || !this.directoryStat(resolvedRoot, resolved)) return 'unchanged';
    if (preserveActivePath) {
      try { this.fileSystem.lstatSync(preserveActivePath); return 'unchanged' } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unchanged';
      }
    }
    let entries: string[];
    try { entries = this.fileSystem.readdirSync(resolved) } catch { return 'unchanged' }
    if (entries.length !== 0 || !this.isSafePath(resolvedRoot, resolved)) return 'unchanged';
    // The async setting check happened before all final synchronous checks.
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
      || ConversationDiagnosticLogPath.isDiagnosticFilename(canonicalName)
      || ConversationDiagnosticLogPath.isLegacyDiagnosticFilename(canonicalName);
  }

  private isSafePath(rootDirectory: string, candidatePath: string): boolean {
    try {
      const root = this.fileSystem.realpathSync(rootDirectory);
      const candidate = path.resolve(candidatePath);
      const relative = path.relative(root, candidate);
      if (relative === '..' || relative.startsWith(`..${ path.sep }`) || path.isAbsolute(relative)) return false;

      // Refuse symlink traversal below the configured, realpathed root even
      // when the link happens to point back into that root.
      let current = root;
      for (const segment of relative.split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        if (this.fileSystem.lstatSync(current).isSymbolicLink()) return false;
      }

      const canonicalCandidate = this.fileSystem.realpathSync(candidate);
      const canonicalRelative = path.relative(root, canonicalCandidate);
      if (canonicalRelative === '..' || canonicalRelative.startsWith(`..${ path.sep }`)
        || path.isAbsolute(canonicalRelative)) return false;
      return this.pathSafety.isMountedPath(root, canonicalCandidate) === false;
    } catch { return false }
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

