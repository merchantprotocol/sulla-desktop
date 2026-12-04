// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { DiagnosticLogBackupPolicy, type DiagnosticLogBackupIdentity } from './DiagnosticLogBackupPolicy';
import type { DiagnosticLogPathSafety } from './DiagnosticLogPathSafety';

export const DIAGNOSTIC_LOG_SEGMENT_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[A-Za-z0-9-]{8,80}$/;

interface SafeSegment extends DiagnosticLogBackupIdentity {
  directoryPath: string;
  filePath: string;
  directoryDevice: number;
  directoryInode: number;
}

/** Writer-side fallback for the historical per-topic bound when no engine is running. */
export class DiagnosticLogSegmentBackupRetention {
  private readonly uid = process.getuid?.();
  private readonly policy: DiagnosticLogBackupPolicy;

  constructor(
    private readonly fileSystem: typeof fs,
    private readonly safety: DiagnosticLogPathSafety,
    private readonly segmentsDirectory: string,
    private readonly applicationLogNames: readonly string[],
    private readonly maxBackupCount: number,
  ) {
    this.policy = new DiagnosticLogBackupPolicy(applicationLogNames, maxBackupCount);
  }

  /** Prunes only proven closed application segments, and only during an existing writer rotation. */
  retain(logRoot: string, basename: string): void {
    if (!this.applicationLogNames.includes(basename) || !Number.isSafeInteger(this.maxBackupCount) || this.maxBackupCount < 1) return;
    try {
      const rootPath = path.resolve(logRoot);
      const root = this.directoryStat(rootPath, false);
      if (!root || root === 'unsafe' || this.safety.isMountedPath(rootPath, rootPath) !== false) return;

      const segmentsRoot = path.join(rootPath, this.segmentsDirectory);
      const segmentsDirectory = this.directoryStat(segmentsRoot, true, root.dev);
      if (!segmentsDirectory || segmentsDirectory === 'unsafe') return;
      const topicRoot = path.join(segmentsRoot, path.basename(basename, '.log'));
      const topicDirectory = this.directoryStat(topicRoot, true, root.dev);
      if (!topicDirectory || topicDirectory === 'unsafe') return;

      const segmentIds = this.fileSystem.readdirSync(topicRoot);
      if (segmentIds.length <= this.maxBackupCount) return;
      const segments: SafeSegment[] = [];
      for (const segmentId of segmentIds) {
        if (!DIAGNOSTIC_LOG_SEGMENT_NAME.test(segmentId)) return;
        const segment = this.readSegment(topicRoot, basename, segmentId, root.dev);
        if (!segment || this.safety.isMountedPath(rootPath, segment.filePath) !== false
          || this.safety.hasOpenDescriptor(segment.filePath) !== false) return;
        segments.push(segment);
      }

      const overflow = this.policy.overflowCandidates('application-logs', segments, segments);
      for (const candidate of overflow) {
        const segment = segments.find(item => this.policy.sameIdentity(item, candidate));
        if (!segment || !this.removeExactSegment(rootPath, segment)) return;
      }
    } catch {
      // An incomplete inventory or failed liveness probe keeps history; it never broadens deletion.
    }
  }

  private readSegment(
    topicRoot: string,
    basename: string,
    segmentId: string,
    rootDevice: number,
  ): SafeSegment | undefined {
    const directoryPath = path.join(topicRoot, segmentId);
    const directory = this.directoryStat(directoryPath, true, rootDevice);
    if (!directory || directory === 'unsafe') return undefined;
    const names = this.fileSystem.readdirSync(directoryPath);
    if (names.length !== 1 || names[0] !== basename) return undefined;
    const filePath = path.join(directoryPath, basename);
    const stat = this.regularFileStat(filePath, rootDevice);
    if (!stat || stat === 'unsafe') return undefined;
    return {
      basename,
      segmentId,
      device: stat.dev,
      inode: stat.ino,
      sizeBytes: stat.size,
      modifiedAtMs: stat.mtimeMs,
      directoryPath,
      filePath,
      directoryDevice: directory.dev,
      directoryInode: directory.ino,
    };
  }

  private removeExactSegment(rootPath: string, candidate: SafeSegment): boolean {
    const root = this.directoryStat(rootPath, false);
    if (!root || root === 'unsafe') return false;
    const directory = this.directoryStat(candidate.directoryPath, true, root.dev);
    const file = this.regularFileStat(candidate.filePath, root.dev);
    if (!directory || directory === 'unsafe' || !file || file === 'unsafe'
      || directory.dev !== candidate.directoryDevice || directory.ino !== candidate.directoryInode
      || !this.matchesIdentity(file, candidate)
      || this.safety.isMountedPath(rootPath, candidate.filePath) !== false
      || this.safety.hasOpenDescriptor(candidate.filePath) !== false
      || this.fileSystem.readdirSync(candidate.directoryPath).join('\0') !== candidate.basename) return false;

    // Refresh liveness before the final synchronous inode check, as the owner-service expiry path does.
    if (this.safety.isMountedPath(rootPath, candidate.filePath) !== false
      || this.safety.hasOpenDescriptor(candidate.filePath, true) !== false) return false;

    const finalDirectory = this.directoryStat(candidate.directoryPath, true, root.dev);
    const finalFile = this.regularFileStat(candidate.filePath, root.dev);
    if (!finalDirectory || finalDirectory === 'unsafe' || finalDirectory.dev !== directory.dev
      || finalDirectory.ino !== directory.ino || !finalFile || finalFile === 'unsafe'
      || !this.matchesIdentity(finalFile, candidate)
      || this.fileSystem.readdirSync(candidate.directoryPath).join('\0') !== candidate.basename) return false;

    this.fileSystem.unlinkSync(candidate.filePath);
    try {
      const after = this.fileSystem.lstatSync(candidate.directoryPath);
      if (after.isDirectory() && !after.isSymbolicLink() && after.dev === directory.dev && after.ino === directory.ino
        && this.fileSystem.readdirSync(candidate.directoryPath).length === 0) this.fileSystem.rmdirSync(candidate.directoryPath);
    } catch {
      // The exact file is already removed; unexpected directory contents remain untouched.
    }
    return true;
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

  private regularFileStat(filePath: string, rootDevice: number): fs.Stats | 'unsafe' | undefined {
    try {
      const stat = this.fileSystem.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 0
        || !Number.isSafeInteger(stat.dev) || !Number.isSafeInteger(stat.ino) || (this.uid !== undefined && stat.uid !== this.uid)
        || (stat.mode & 0o077) !== 0 || stat.dev !== rootDevice
        || this.fileSystem.realpathSync(filePath) !== path.resolve(filePath)) return 'unsafe';
      return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return 'unsafe';
    }
  }

  private matchesIdentity(stat: fs.Stats, candidate: DiagnosticLogBackupIdentity): boolean {
    return stat.dev === candidate.device && stat.ino === candidate.inode && stat.size === candidate.sizeBytes
      && stat.mtimeMs === candidate.modifiedAtMs;
  }
}
