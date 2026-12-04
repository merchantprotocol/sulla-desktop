// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import {
  APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS,
  APPLICATION_DIAGNOSTIC_LOG_NAMES,
  CONVERSATION_DIAGNOSTIC_LOG_NAMES,
  DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY,
} from '@pkg/utils/DiagnosticLogFileWriter';
import { ConversationDiagnosticLogPath } from '@pkg/agent/services/ConversationDiagnosticLogPath';
import type { DiagnosticLogRetentionCategory } from './DiagnosticRetentionAdapterPort';
import { ProcessDiagnosticLogPathSafety, type DiagnosticLogPathSafety } from './DiagnosticLogPathSafety';

export interface DiagnosticLogConversationOwner {
  id: string;
  channel_id: string | null;
  status: string;
  closed_at: string | null;
}

export interface DiagnosticLogConversationOwnerRepository {
  listDiagnosticLogOwners(): Promise<readonly DiagnosticLogConversationOwner[]>;
}

export interface DiagnosticLogRetentionPaths {
  applicationLogsDir(): string;
  conversationLogsDir(): string;
}

/** Path-free, exact-inode identity captured in the adapter's private plan store. */
export interface DiagnosticLogSegmentIdentity {
  basename: string;
  segmentId: string;
  device: number;
  inode: number;
  sizeBytes: number;
  modifiedAtMs: number;
}

export interface DiagnosticLogSegmentInventory {
  complete: boolean;
  usedBytes: number;
  candidates: DiagnosticLogSegmentIdentity[];
  /** All structurally valid writer segments, including ones that are open or mounted and not expirable. */
  segments?: DiagnosticLogSegmentIdentity[];
  /** Oldest safe application segments beyond the historical per-topic backup count. */
  backupOverflowCandidates?: DiagnosticLogSegmentIdentity[];
  blockers: string[];
}

export interface DiagnosticLogSegmentExpiryResult {
  removed: boolean;
  removedBytes: number;
  blockerCode?: string;
}

export interface DiagnosticLogSegmentOwner {
  inspect(category: DiagnosticLogRetentionCategory): Promise<DiagnosticLogSegmentInventory>;
  expireClosedDiagnosticSegment(
    category: DiagnosticLogRetentionCategory,
    candidate: DiagnosticLogSegmentIdentity,
    cutoffMs: number | null,
    isExecutionAllowed?: () => boolean,
    maxBackupCount?: number,
  ): Promise<DiagnosticLogSegmentExpiryResult>;
}


interface ConversationLogProvenance {
  state: 'closed' | 'active' | 'protected' | 'unknown';
}

interface FoundSegment {
  identity: DiagnosticLogSegmentIdentity;
  filePath: string;
}

/**
 * Owns only writer-created `.log` segment directories below the reserved private namespace.
 * It has no generic unlink method and never considers transcripts, indexes, active paths,
 * unknown topic names, symlinks, hard links, mount points, or unowned conversation logs.
 */
export class DiagnosticLogSegmentOwnerService implements DiagnosticLogSegmentOwner {
  private static readonly segmentName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[A-Za-z0-9-]{8,80}$/;
  private readonly uid = process.getuid?.();

  constructor(
    private readonly paths: DiagnosticLogRetentionPaths,
    private readonly conversations: DiagnosticLogConversationOwnerRepository,
    private readonly safety: DiagnosticLogPathSafety = new ProcessDiagnosticLogPathSafety(),
    private readonly fileSystem: typeof fs = fs,
  ) {}

  async inspect(category: DiagnosticLogRetentionCategory): Promise<DiagnosticLogSegmentInventory> {
    try {
      const rootPath = this.rootPath(category);
      const root = this.directoryStat(rootPath, false);
      if (!root || this.safety.isMountedPath(rootPath, rootPath) !== false) return this.unknown('diagnostic-log-root-unsafe');

      const provenance = category === 'conversation-logs' ? await this.conversationProvenance() : new Map<string, ConversationLogProvenance>();
      if (provenance === undefined) return this.unknown('diagnostic-log-owner-unavailable');
      const knownNames = this.knownNames(category, provenance);
      let usedBytes = 0;
      let complete = true;
      const blockers = new Set<string>();

      for (const basename of knownNames) {
        const activePath = path.join(rootPath, basename);
        const active = this.regularFileStat(activePath, root.dev, false);
        if (active === 'unsafe') {
          complete = false;
          blockers.add('diagnostic-log-active-path-unsafe');
        } else if (active) {
          usedBytes = this.addBytes(usedBytes, active.size);
          if (usedBytes < 0) return this.unknown('diagnostic-log-size-overflow');
        }
      }

      const segmentsRoot = path.join(rootPath, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY);
      const segmentRoot = this.directoryStat(segmentsRoot, true, root.dev);
      if (segmentRoot === 'unsafe') return this.unknown('diagnostic-log-segment-root-unsafe');
      if (!segmentRoot) return { complete, usedBytes, candidates: [], segments: [], blockers: [...blockers] };

      const allSegments: FoundSegment[] = [];
      const expirableSegments: FoundSegment[] = [];
      for (const topicName of this.fileSystem.readdirSync(segmentsRoot)) {
        const basename = `${ topicName }.log`;
        const owner = provenance.get(basename);
        if (!knownNames.has(basename) || (category === 'conversation-logs' && !CONVERSATION_DIAGNOSTIC_LOG_NAMES.includes(basename as (typeof CONVERSATION_DIAGNOSTIC_LOG_NAMES)[number]) && !owner)) {
          complete = false;
          blockers.add('diagnostic-log-provenance-unknown');
          continue;
        }
        const topicRoot = path.join(segmentsRoot, topicName);
        if (this.directoryStat(topicRoot, true, root.dev) === 'unsafe') {
          complete = false;
          blockers.add('diagnostic-log-topic-directory-unsafe');
          continue;
        }
        if (!this.directoryStat(topicRoot, true, root.dev)) continue;
        for (const segmentId of this.fileSystem.readdirSync(topicRoot)) {
          if (!DiagnosticLogSegmentOwnerService.segmentName.test(segmentId)) {
            complete = false;
            blockers.add('diagnostic-log-segment-name-unknown');
            continue;
          }
          const found = this.readSegment(category, rootPath, topicName, basename, segmentId, root.dev, provenance);
          if (!found) {
            complete = false;
            blockers.add('diagnostic-log-segment-unsafe');
            continue;
          }
          usedBytes = this.addBytes(usedBytes, found.identity.sizeBytes);
          if (usedBytes < 0) return this.unknown('diagnostic-log-size-overflow');
          allSegments.push(found);
          const ownerState = provenance.get(basename)?.state;
          if (category === 'conversation-logs' && owner && ownerState !== 'closed') {
            blockers.add(ownerState === 'active' ? 'diagnostic-log-owner-active' : 'diagnostic-log-owner-protected');
            continue;
          }
          const open = this.safety.hasOpenDescriptor(found.filePath);
          const mounted = this.safety.isMountedPath(rootPath, found.filePath);
          if (open === undefined || mounted === undefined) {
            complete = false;
            blockers.add('diagnostic-log-liveness-unknown');
            continue;
          }
          if (open || mounted) {
            blockers.add(open ? 'diagnostic-log-segment-open' : 'diagnostic-log-segment-mounted');
            continue;
          }
          expirableSegments.push(found);
        }
      }

      return {
        complete,
        usedBytes,
        candidates: expirableSegments.map(segment => segment.identity),
        segments: allSegments.map(segment => segment.identity),
        backupOverflowCandidates: this.backupOverflowCandidates(category, allSegments, expirableSegments),
        blockers: [...blockers],
      };
    } catch {
      return this.unknown('diagnostic-log-inventory-failed');
    }
  }

  async expireClosedDiagnosticSegment(
    category: DiagnosticLogRetentionCategory,
    candidate: DiagnosticLogSegmentIdentity,
    cutoffMs: number | null,
    isExecutionAllowed: () => boolean = () => true,
    maxBackupCount?: number,
  ): Promise<DiagnosticLogSegmentExpiryResult> {
    try {
      if (!isExecutionAllowed()) return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-execution-stopped' };
      if (!this.validIdentity(candidate) || (cutoffMs !== null && candidate.modifiedAtMs > cutoffMs)
        || (maxBackupCount !== undefined && (!Number.isSafeInteger(maxBackupCount) || maxBackupCount < 1))) {
        return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-candidate-ineligible' };
      }
      const inventory = await this.inspect(category);
      if (!isExecutionAllowed()) return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-execution-stopped' };
      if (!inventory.complete) return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-inventory-incomplete' };
      const current = inventory.candidates.find(item => this.sameIdentity(item, candidate));
      if (!current) return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-candidate-changed' };
      if (maxBackupCount !== undefined && !this.isBackupOverflow(category, candidate, inventory, maxBackupCount)) {
        return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-backup-limit-satisfied' };
      }

      const rootPath = this.rootPath(category);
      const root = this.directoryStat(rootPath, false);
      if (!root || this.safety.isMountedPath(rootPath, rootPath) !== false) return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-root-unsafe' };
      const topicRoot = path.join(rootPath, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, path.basename(candidate.basename, '.log'));
      const segmentPath = path.join(topicRoot, candidate.segmentId);
      const filePath = path.join(segmentPath, candidate.basename);
      const directory = this.directoryStat(segmentPath, true, root.dev);
      const file = this.regularFileStat(filePath, root.dev, true);
      if (!directory || directory === 'unsafe' || !file || file === 'unsafe' || !this.matchesStat(file, candidate)
        || (cutoffMs !== null && file.mtimeMs > cutoffMs) || this.safety.isMountedPath(rootPath, filePath) !== false
        || this.safety.hasOpenDescriptor(filePath) !== false
        || this.fileSystem.readdirSync(segmentPath).join('\0') !== candidate.basename) {
        return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-candidate-revalidation-failed' };
      }

      if (category === 'conversation-logs' && !await this.isClosedConversationLog(candidate.basename)) {
        return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-owner-no-longer-closed' };
      }
      if (!isExecutionAllowed()) return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-execution-stopped' };

      // Liveness probes can be slow (notably lsof on macOS). Run them before the final identity
      // check so a replacement during a probe is rejected, not unlinked by the stale path.
      if (this.safety.isMountedPath(rootPath, filePath) !== false || this.safety.hasOpenDescriptor(filePath, true) !== false) {
        return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-liveness-changed' };
      }

      if (maxBackupCount !== undefined) {
        const latest = await this.inspect(category);
        if (!isExecutionAllowed()) return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-execution-stopped' };
        if (!latest.complete || !latest.candidates.some(item => this.sameIdentity(item, candidate))
          || !this.isBackupOverflow(category, candidate, latest, maxBackupCount)) {
          return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-backup-limit-changed' };
        }
      }

      // Final exact-inode check follows all awaits and liveness probes; no path substitution is
      // accepted between this synchronous check and unlink.
      const finalDirectory = this.directoryStat(segmentPath, true, root.dev);
      const immediatelyBeforeExpiry = this.regularFileStat(filePath, root.dev, true);
      if (!finalDirectory || finalDirectory === 'unsafe' || !directory || directory === 'unsafe'
        || finalDirectory.dev !== directory.dev || finalDirectory.ino !== directory.ino
        || !immediatelyBeforeExpiry || immediatelyBeforeExpiry === 'unsafe' || !this.matchesStat(immediatelyBeforeExpiry, candidate)
        || (cutoffMs !== null && immediatelyBeforeExpiry.mtimeMs > cutoffMs)
        || this.fileSystem.readdirSync(segmentPath).join('\0') !== candidate.basename) {
        return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-inode-changed' };
      }
      if (!isExecutionAllowed()) return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-execution-stopped' };
      this.fileSystem.unlinkSync(filePath);
      try {
        const after = this.fileSystem.lstatSync(segmentPath);
        if (after.isDirectory() && !after.isSymbolicLink() && after.dev === directory.dev && after.ino === directory.ino
          && this.fileSystem.readdirSync(segmentPath).length === 0) this.fileSystem.rmdirSync(segmentPath);
      } catch { /* The exact file is already expired; an unexpected directory is left untouched. */ }
      return { removed: true, removedBytes: candidate.sizeBytes };
    } catch {
      return { removed: false, removedBytes: 0, blockerCode: 'diagnostic-log-expiry-failed' };
    }
  }

  private async conversationProvenance(): Promise<Map<string, ConversationLogProvenance> | undefined> {
    const rows = await this.conversations.listDiagnosticLogOwners();
    if (!Array.isArray(rows)) return undefined;
    const owners = new Map<string, ConversationLogProvenance>();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id || typeof row.status !== 'string') return undefined;
      const basename = ConversationDiagnosticLogPath.basename(row.id, row.channel_id);
      const closedAt = row.closed_at ? Date.parse(row.closed_at) : NaN;
      const state: ConversationLogProvenance['state'] = row.status === 'active' ? 'active'
        : (row.status === 'closed' || row.status === 'archived') && Number.isFinite(closedAt) ? 'closed' : 'protected';
      owners.set(basename, owners.has(basename) ? { state: 'unknown' } : { state });
    }
    return owners;
  }

  private async isClosedConversationLog(basename: string): Promise<boolean> {
    if (CONVERSATION_DIAGNOSTIC_LOG_NAMES.includes(basename as (typeof CONVERSATION_DIAGNOSTIC_LOG_NAMES)[number])) return true;
    try {
      const owners = await this.conversationProvenance();
      return owners?.get(basename)?.state === 'closed';
    } catch {
      return false;
    }
  }

  private knownNames(category: DiagnosticLogRetentionCategory, owners: Map<string, ConversationLogProvenance>): Set<string> {
    return new Set(category === 'application-logs'
      ? APPLICATION_DIAGNOSTIC_LOG_NAMES
      : [...CONVERSATION_DIAGNOSTIC_LOG_NAMES, ...owners.keys()]);
  }

  private readSegment(
    category: DiagnosticLogRetentionCategory,
    rootPath: string,
    topicName: string,
    basename: string,
    segmentId: string,
    rootDevice: number,
    provenance: Map<string, ConversationLogProvenance>,
  ): FoundSegment | undefined {
    const segmentPath = path.join(rootPath, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, topicName, segmentId);
    const segmentDirectory = this.directoryStat(segmentPath, true, rootDevice);
    if (!segmentDirectory || segmentDirectory === 'unsafe') return undefined;
    const names = this.fileSystem.readdirSync(segmentPath);
    if (names.length !== 1 || names[0] !== basename) return undefined;
    if (category === 'conversation-logs' && !CONVERSATION_DIAGNOSTIC_LOG_NAMES.includes(basename as (typeof CONVERSATION_DIAGNOSTIC_LOG_NAMES)[number])) {
      const owner = provenance.get(basename);
      if (!owner || owner.state === 'unknown') return undefined;
    }
    const filePath = path.join(segmentPath, basename);
    const stat = this.regularFileStat(filePath, rootDevice, true);
    if (!stat || stat === 'unsafe') return undefined;
    return {
      filePath,
      identity: {
        basename,
        segmentId,
        device: stat.dev,
        inode: stat.ino,
        sizeBytes: stat.size,
        modifiedAtMs: stat.mtimeMs,
      },
    };
  }

  private rootPath(category: DiagnosticLogRetentionCategory): string {
    const requested = path.resolve(category === 'application-logs' ? this.paths.applicationLogsDir() : this.paths.conversationLogsDir());
    const stat = this.fileSystem.lstatSync(requested);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Diagnostic log root is not an owned directory');
    if (this.fileSystem.realpathSync(requested) !== requested) throw new Error('Diagnostic log root resolves through an alias');
    return requested;
  }

  private directoryStat(directory: string, privateDirectory: boolean, rootDevice?: number): fs.Stats | 'unsafe' | undefined {
    try {
      const stat = this.fileSystem.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (this.uid !== undefined && stat.uid !== this.uid)
        || (privateDirectory && (stat.mode & 0o077) !== 0)
        || (rootDevice !== undefined && stat.dev !== rootDevice)
        || this.fileSystem.realpathSync(directory) !== path.resolve(directory)) return 'unsafe';
      return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return 'unsafe';
    }
  }

  private regularFileStat(filePath: string, rootDevice: number, privateFile: boolean): fs.Stats | 'unsafe' | undefined {
    try {
      const stat = this.fileSystem.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 0
        || !Number.isSafeInteger(stat.dev) || !Number.isSafeInteger(stat.ino) || (this.uid !== undefined && stat.uid !== this.uid)
        || (privateFile && (stat.mode & 0o077) !== 0) || stat.dev !== rootDevice
        || this.fileSystem.realpathSync(filePath) !== path.resolve(filePath)) return 'unsafe';
      return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return 'unsafe';
    }
  }

  private addBytes(left: number, right: number): number {
    const total = left + right;
    return Number.isSafeInteger(total) ? total : -1;
  }

  private validIdentity(candidate: DiagnosticLogSegmentIdentity): boolean {
    return /^([A-Za-z0-9][A-Za-z0-9._-]{0,120})\.log$/.test(candidate.basename)
      && DiagnosticLogSegmentOwnerService.segmentName.test(candidate.segmentId)
      && Number.isSafeInteger(candidate.device) && Number.isSafeInteger(candidate.inode)
      && Number.isSafeInteger(candidate.sizeBytes) && candidate.sizeBytes >= 0
      && Number.isFinite(candidate.modifiedAtMs);
  }

  private sameIdentity(left: DiagnosticLogSegmentIdentity, right: DiagnosticLogSegmentIdentity): boolean {
    return left.basename === right.basename && left.segmentId === right.segmentId && left.device === right.device
      && left.inode === right.inode && left.sizeBytes === right.sizeBytes && left.modifiedAtMs === right.modifiedAtMs;
  }

  private isBackupOverflow(
    category: DiagnosticLogRetentionCategory,
    candidate: DiagnosticLogSegmentIdentity,
    inventory: DiagnosticLogSegmentInventory,
    maxBackupCount: number,
  ): boolean {
    if (category !== 'application-logs'
      || !APPLICATION_DIAGNOSTIC_LOG_NAMES.includes(candidate.basename as (typeof APPLICATION_DIAGNOSTIC_LOG_NAMES)[number])) return false;
    const topicSegments = (inventory.segments ?? [])
      .filter(segment => segment.basename === candidate.basename)
      .sort((left, right) => left.segmentId.localeCompare(right.segmentId));
    const overflowCount = Math.max(0, topicSegments.length - maxBackupCount);
    return topicSegments.slice(0, overflowCount).some(segment => this.sameIdentity(segment, candidate));
  }

  private backupOverflowCandidates(
    category: DiagnosticLogRetentionCategory,
    allSegments: readonly FoundSegment[],
    expirableSegments: readonly FoundSegment[],
  ): DiagnosticLogSegmentIdentity[] {
    if (category !== 'application-logs') return [];
    const expirable = new Set(expirableSegments.map(segment => this.identityKey(segment.identity)));
    const overflow: DiagnosticLogSegmentIdentity[] = [];
    for (const basename of APPLICATION_DIAGNOSTIC_LOG_NAMES) {
      const topicSegments = allSegments
        .map(segment => segment.identity)
        .filter(segment => segment.basename === basename)
        .sort((left, right) => left.segmentId.localeCompare(right.segmentId));
      const overflowCount = Math.max(0, topicSegments.length - APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS);
      for (const segment of topicSegments.slice(0, overflowCount)) {
        if (expirable.has(this.identityKey(segment))) overflow.push(segment);
      }
    }
    return overflow;
  }

  private identityKey(identity: DiagnosticLogSegmentIdentity): string {
    return `${ identity.basename }\0${ identity.segmentId }\0${ identity.device }\0${ identity.inode }\0${ identity.sizeBytes }\0${ identity.modifiedAtMs }`;
  }

  private matchesStat(stat: fs.Stats, candidate: DiagnosticLogSegmentIdentity): boolean {
    return stat.dev === candidate.device && stat.ino === candidate.inode && stat.size === candidate.sizeBytes
      && stat.mtimeMs === candidate.modifiedAtMs;
  }

  private unknown(blocker: string): DiagnosticLogSegmentInventory {
    return { complete: false, usedBytes: 0, candidates: [], blockers: [blocker] };
  }
}
