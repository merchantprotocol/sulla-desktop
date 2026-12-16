// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const DIAGNOSTIC_LOG_MAX_BYTES = 16 * 1024 * 1024;
/** Historical per-segment ceiling for the application log files in paths.logs. */
export const APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES = 500 * 1024;
export const DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY = '.sulla-diagnostic-segments';

/** The explicit application topics that may be rotated by the app-wide pass. */
export const APPLICATION_DIAGNOSTIC_LOG_TOPICS = [
  'background', 'commandLine', 'deploymentProfile', 'extensions', 'images', 'integrations',
  'mainmenu', 'moby', 'mock', 'networking', 'perf', 'server', 'settings', 'shortcuts',
  'sulla', 'sullaRuntime', 'update',
] as const;
export const APPLICATION_DIAGNOSTIC_LOG_NAMES = APPLICATION_DIAGNOSTIC_LOG_TOPICS.flatMap(topic => [
  `${ topic }.log`, `${ topic }-renderer.log`,
]).concat('debug-errors.log');

const SAFE_LOG_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.log$/;
const RESERVATION_ATTEMPTS = 4;
const TRUNCATION_SUFFIX = Buffer.from('\n...[diagnostic log entry truncated]\n', 'utf8');
const STALE_LOCK_AGE_MS = 30_000;
/**
 * Locks are only held across one synchronous write, rotate or unlink. A lock
 * older than this is abandoned even if its recorded PID is alive, because the
 * OS may have reused that PID for an unrelated process.
 */
const ABANDONED_LOCK_AGE_MS = 10 * 60_000;

interface DiagnosticLogLockOwner {
  readonly pid: number;
  readonly acquiredAt: number;
  readonly token: string;
}

export interface DiagnosticLogFileWriterOptions {
  fileSystem?: typeof fs;
  now?: () => number;
  /** Largest single entry; longer entries are truncated with a marker. */
  maxEntryBytes?: number;
  /**
   * Size at which the active file is renamed into a segment. Undefined means
   * the writer never rotates. Rotation never deletes: retention belongs to
   * DiagnosticLogExpiryTask alone.
   */
  rotateAtBytes?: number;
  segmentId?: () => string;
}

/** Per-path mkdir lock shared by writers, rotators and expiry before file mutation. */
export class DiagnosticLogPathLock {
  private readonly filePath: string;
  private readonly lockRoot: string;
  private readonly lockDirectory: string;
  private readonly ownerFile: string;
  private readonly reclaimDirectory: string;
  private acquired = false;
  private ownerToken: string | undefined;

  constructor(
    filePath: string,
    private readonly fileSystem: typeof fs = fs,
    private readonly now: () => number = Date.now,
  ) {
    this.filePath = path.resolve(filePath);
    const marker = `${ path.sep }${ DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY }${ path.sep }`;
    const markerIndex = this.filePath.lastIndexOf(marker);
    const root = markerIndex >= 0 ? this.filePath.slice(0, markerIndex) : path.dirname(this.filePath);
    this.lockRoot = path.join(root, '.sulla-diagnostic-locks');
    const key = createHash('sha256').update(this.filePath).digest('hex');
    this.lockDirectory = path.join(this.lockRoot, key);
    this.ownerFile = path.join(this.lockDirectory, 'owner.json');
    this.reclaimDirectory = path.join(this.lockRoot, `${ key }.reclaim`);
  }

  acquire(): boolean {
    this.fileSystem.mkdirSync(this.lockRoot, { recursive: true, mode: 0o700 });
    const rootStat = this.fileSystem.lstatSync(this.lockRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    if (this.createLockDirectory()) return true;
    if (!this.reclaimStaleLock()) return false;
    // A writer can win the newly freed path first; never steal that lock.
    return this.createLockDirectory();
  }

  isHeldFor(filePath: string): boolean {
    return this.acquired && this.filePath === path.resolve(filePath);
  }

  release(): void {
    if (!this.acquired) return;
    this.acquired = false;
    const ownerToken = this.ownerToken;
    this.ownerToken = undefined;
    if (!ownerToken || !this.ownsLock(ownerToken)) return;
    try {
      this.fileSystem.unlinkSync(this.ownerFile);
      this.fileSystem.rmdirSync(this.lockDirectory);
    } catch { /* leave an unexpected or replaced lock path untouched */ }
  }

  private createLockDirectory(): boolean {
    try {
      this.fileSystem.mkdirSync(this.lockDirectory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }

    const owner: DiagnosticLogLockOwner = {
      pid: process.pid,
      acquiredAt: this.now(),
      token: randomUUID(),
    };
    try {
      this.fileSystem.writeFileSync(this.ownerFile, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
      this.ownerToken = owner.token;
      this.acquired = true;
      return true;
    } catch {
      // The directory is ours only while it is empty. If an unexpected owner
      // record appeared, leave it alone rather than deleting another lock.
      try {
        this.fileSystem.lstatSync(this.ownerFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          try { this.fileSystem.rmdirSync(this.lockDirectory) } catch { /* fail closed */ }
        }
      }
      return false;
    }
  }

  private reclaimStaleLock(): boolean {
    // One synchronous reclaimer per path. A guard left by a crashed reclaimer
    // is itself reclaimed once it is empty and old enough.
    if (!this.enterReclaimGuard()) return false;
    try {
      const initial = this.readLockOwner();
      if (!initial) return this.reclaimOwnerlessLock();
      if (!this.isReclaimableOwner(initial.owner)) return false;

      const current = this.readLockOwner();
      if (!current || current.raw !== initial.raw
        || current.directory.dev !== initial.directory.dev || current.directory.ino !== initial.directory.ino
        || current.ownerFile.dev !== initial.ownerFile.dev || current.ownerFile.ino !== initial.ownerFile.ino
        || !this.isReclaimableOwner(current.owner)) return false;

      // The path remains present until both operations finish, so no new writer
      // can acquire it between deleting its confirmed-dead owner and rmdir.
      this.fileSystem.unlinkSync(this.ownerFile);
      this.fileSystem.rmdirSync(this.lockDirectory);
      return true;
    } catch {
      return false;
    } finally {
      try { this.fileSystem.rmdirSync(this.reclaimDirectory) } catch { /* unknown guard is never removed */ }
    }
  }

  private enterReclaimGuard(): boolean {
    try {
      this.fileSystem.mkdirSync(this.reclaimDirectory, { mode: 0o700 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
    if (!this.isStaleEmptyDirectory(this.reclaimDirectory)) return false;
    try { this.fileSystem.rmdirSync(this.reclaimDirectory) } catch { return false }
    try {
      this.fileSystem.mkdirSync(this.reclaimDirectory, { mode: 0o700 });
      return true;
    } catch {
      return false;
    }
  }

  /** A crash between mkdir and the owner write leaves an empty lock directory. */
  private reclaimOwnerlessLock(): boolean {
    if (!this.isStaleEmptyDirectory(this.lockDirectory)) return false;
    try {
      this.fileSystem.rmdirSync(this.lockDirectory);
      return true;
    } catch {
      return false;
    }
  }

  private isReclaimableOwner(owner: DiagnosticLogLockOwner): boolean {
    const age = this.ageOf(owner.acquiredAt);
    if (age === undefined || age < STALE_LOCK_AGE_MS) return false;
    if (age >= ABANDONED_LOCK_AGE_MS) return true;
    return this.isProcessAlive(owner.pid) === false;
  }

  private isStaleEmptyDirectory(directory: string): boolean {
    try {
      const stat = this.fileSystem.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      if (this.fileSystem.readdirSync(directory).length !== 0) return false;
      const age = this.ageOf(stat.mtimeMs);
      return age !== undefined && age >= STALE_LOCK_AGE_MS;
    } catch {
      return false;
    }
  }

  /** Absolute distance, so a clock stepped backwards still ages a lock out. */
  private ageOf(timestampMs: number): number | undefined {
    const now = this.now();
    if (!Number.isFinite(now) || !Number.isFinite(timestampMs)) return undefined;
    return Math.abs(now - timestampMs);
  }

  private readLockOwner(): {
    owner: DiagnosticLogLockOwner;
    raw: string;
    directory: fs.Stats;
    ownerFile: fs.Stats;
  } | undefined {
    try {
      const directory = this.fileSystem.lstatSync(this.lockDirectory);
      const ownerFile = this.fileSystem.lstatSync(this.ownerFile);
      if (!directory.isDirectory() || directory.isSymbolicLink() || !ownerFile.isFile()
        || ownerFile.isSymbolicLink() || ownerFile.nlink !== 1) return undefined;
      const raw = this.fileSystem.readFileSync(this.ownerFile, 'utf8');
      const owner = JSON.parse(raw) as Partial<DiagnosticLogLockOwner>;
      if (!Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0
        || !Number.isFinite(owner.acquiredAt) || typeof owner.token !== 'string'
        || !/^[0-9a-f-]{36}$/i.test(owner.token)) return undefined;
      return { owner: owner as DiagnosticLogLockOwner, raw, directory, ownerFile };
    } catch {
      return undefined;
    }
  }

  private isProcessAlive(pid: number): boolean | undefined {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      return undefined;
    }
  }

  private ownsLock(token: string): boolean {
    const current = this.readLockOwner();
    return current?.owner.pid === process.pid && current.owner.token === token;
  }
}

/**
 * Renames one closed active diagnostic file to a unique timestamped segment.
 * It never deletes or truncates: DiagnosticLogExpiryTask is the only deleter.
 */
export class DiagnosticLogSegmentRotator {
  constructor(
    private readonly fileSystem: typeof fs = fs,
    private readonly now: () => number = Date.now,
    private readonly segmentId: () => string = randomUUID,
  ) {}

  rotateFile(activePath: string, at = this.now()): string | undefined {
    const resolved = path.resolve(activePath);
    if (!SAFE_LOG_BASENAME.test(path.basename(resolved)) || !this.isSafeDirectory(path.dirname(resolved))) return undefined;
    const lock = new DiagnosticLogPathLock(resolved, this.fileSystem);
    if (!lock.acquire()) return undefined;
    try { return this.rotateFileUnderLock(resolved, at) } finally { lock.release() }
  }

  rotateFileWithLock(activePath: string, at: number, lock: DiagnosticLogPathLock): string | undefined {
    const resolved = path.resolve(activePath);
    if (!lock.isHeldFor(resolved) || !SAFE_LOG_BASENAME.test(path.basename(resolved))
      || !this.isSafeDirectory(path.dirname(resolved))) return undefined;
    return this.rotateFileUnderLock(resolved, at);
  }

  /** Rotate only explicitly allowed application files; unknown files are never touched. */
  rotateDirectory(directory: string, activeNames: readonly string[] = APPLICATION_DIAGNOSTIC_LOG_NAMES): string[] {
    const resolved = path.resolve(directory);
    if (!this.isSafeDirectory(resolved)) return [];

    const rotated: string[] = [];
    for (const name of activeNames) {
      if (path.basename(name) !== name || !SAFE_LOG_BASENAME.test(name)) continue;
      const segment = this.rotateFile(path.join(resolved, name));
      if (segment) rotated.push(segment);
    }
    return rotated;
  }

  private rotateFileUnderLock(resolved: string, at: number): string | undefined {
    const before = this.regularFileStat(resolved);
    if (!before || before.nlink !== 1 || before.size === 0) return undefined;

    const parsedAt = Number.isFinite(at) ? at : this.now();
    const timestamp = new Date(parsedAt);
    if (!Number.isFinite(timestamp.getTime())) return undefined;
    const stamp = timestamp.toISOString().replace(/[:.]/g, '-');
    const basename = path.basename(resolved);
    const stem = basename.slice(0, -path.extname(basename).length);
    const segmentsRoot = path.join(path.dirname(resolved), DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY);
    const topicRoot = path.join(segmentsRoot, stem);
    if (!this.ensureDirectory(segmentsRoot) || !this.ensureDirectory(topicRoot)) return undefined;

    for (let attempt = 0; attempt < RESERVATION_ATTEMPTS; attempt++) {
      const id = this.segmentId();
      if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) return undefined;
      const segmentDirectory = path.join(topicRoot, `${ stamp }-${ id }`);
      try {
        // A unique directory is an atomic no-clobber reservation. Renaming into
        // its empty namespace avoids a check-then-rename overwrite race.
        this.fileSystem.mkdirSync(segmentDirectory, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        return undefined;
      }
      if (!this.isSafeDirectory(segmentDirectory)) return undefined;
      const destination = path.join(segmentDirectory, basename);

      // Re-check the same inode immediately before rename. Any replacement or symlink fails closed.
      const current = this.regularFileStat(resolved);
      if (!current || current.dev !== before.dev || current.ino !== before.ino) {
        this.removeEmptyDirectory(segmentDirectory);
        return undefined;
      }
      // Expiry locks the segment path, not the active path. Hold that same
      // destination lock through rename so expiry cannot unlink a segment
      // the rotator is still finalizing.
      const destinationLock = new DiagnosticLogPathLock(destination, this.fileSystem);
      if (!destinationLock.acquire()) {
        this.removeEmptyDirectory(segmentDirectory);
        return undefined;
      }
      try {
        this.fileSystem.renameSync(resolved, destination);
        const moved = this.regularFileStat(destination);
        if (!moved || moved.dev !== before.dev || moved.ino !== before.ino) return undefined;
        if ((moved.mode & 0o077) !== 0) {
          try { this.fileSystem.chmodSync(destination, 0o600) } catch { /* the segment remains intact */ }
        }
        return destination;
      } catch {
        this.removeEmptyDirectory(segmentDirectory);
        return undefined;
      } finally { destinationLock.release() }
    }
    return undefined;
  }

  private regularFileStat(filePath: string): fs.Stats | undefined {
    try {
      const stat = this.fileSystem.lstatSync(filePath);
      return stat.isFile() && !stat.isSymbolicLink() ? stat : undefined;
    } catch { return undefined }
  }

  private isSafeDirectory(directory: string): boolean {
    try {
      const stat = this.fileSystem.lstatSync(directory);
      return stat.isDirectory() && !stat.isSymbolicLink();
    } catch {
      return false;
    }
  }

  private ensureDirectory(directory: string): boolean {
    try {
      this.fileSystem.mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
    return this.isSafeDirectory(directory);
  }

  private removeEmptyDirectory(directory: string): void {
    try { this.fileSystem.rmdirSync(directory) } catch { /* leave unexpected files untouched */ }
  }
}

/**
 * Append-only diagnostic writer. It keeps one O_APPEND|O_NOFOLLOW descriptor
 * open, so an append is one write syscall. When `rotateAtBytes` is set, the
 * active file is renamed into a segment before an append would cross it; the
 * path inode is re-checked only then. The writer never deletes, prunes or
 * truncates anything.
 */
export class DiagnosticLogFileWriter {
  private readonly filePath: string;
  private readonly fileSystem: typeof fs;
  private readonly now: () => number;
  private readonly maxEntryBytes: number;
  private readonly rotateAtBytes: number | undefined;
  private readonly rotator: DiagnosticLogSegmentRotator;
  private descriptor: number | undefined;
  private descriptorIdentity: { dev: number; ino: number } | undefined;
  /** Bytes known to be in the open file; refreshed from fstat before rotating. */
  private knownBytes = 0;

  constructor(filePath: string, options: DiagnosticLogFileWriterOptions = {}) {
    this.filePath = path.resolve(filePath);
    if (!SAFE_LOG_BASENAME.test(path.basename(this.filePath))) throw new Error('Invalid diagnostic log filename');
    this.fileSystem = options.fileSystem ?? fs;
    this.now = options.now ?? Date.now;
    this.rotateAtBytes = options.rotateAtBytes === undefined ? undefined : Math.max(1, Math.floor(options.rotateAtBytes));
    this.maxEntryBytes = Math.max(1, Math.floor(options.maxEntryBytes ?? this.rotateAtBytes ?? DIAGNOSTIC_LOG_MAX_BYTES));
    this.rotator = new DiagnosticLogSegmentRotator(this.fileSystem, this.now, options.segmentId);
  }

  append(contents: string | Buffer): void {
    const payload = this.boundPayload(Buffer.isBuffer(contents) ? contents : Buffer.from(contents));
    if (payload.length === 0) return;
    let descriptor = this.openDescriptor();
    if (this.rotateAtBytes !== undefined && this.knownBytes + payload.length > this.rotateAtBytes) {
      this.rotateIfDue(payload.length);
      descriptor = this.openDescriptor();
    }
    try {
      this.writeAll(descriptor, payload);
    } catch (error) {
      // Drop a broken handle; the next append re-opens the path safely.
      this.close();
      throw error;
    }
    this.knownBytes += payload.length;
  }

  /** Close the handle so the next append re-opens the path (after factory reset or rotation). */
  reopen(): void {
    this.close();
  }

  close(): void {
    const descriptor = this.descriptor;
    this.descriptor = undefined;
    this.descriptorIdentity = undefined;
    this.knownBytes = 0;
    if (descriptor !== undefined) {
      try { this.fileSystem.closeSync(descriptor) } catch { /* already closed */ }
    }
  }

  sync(): void {
    if (this.descriptor === undefined) return;
    try { this.fileSystem.fsyncSync(this.descriptor) } catch { /* best-effort durability */ }
  }

  private rotateIfDue(incomingBytes: number): void {
    if (this.descriptor === undefined || this.rotateAtBytes === undefined) return;
    // Other processes may append to the same file; trust the inode, not our count.
    try { this.knownBytes = this.fileSystem.fstatSync(this.descriptor).size } catch {
      this.close();
      return;
    }
    if (this.knownBytes === 0 || this.knownBytes + incomingBytes <= this.rotateAtBytes) return;

    const lock = new DiagnosticLogPathLock(this.filePath, this.fileSystem, this.now);
    let acquired = false;
    try { acquired = lock.acquire() } catch { acquired = false }
    let reopened = false;
    if (acquired) {
      try {
        const current = this.regularFileStat(this.filePath);
        const sameInode = current && this.descriptorIdentity
          && current.dev === this.descriptorIdentity.dev && current.ino === this.descriptorIdentity.ino;
        // If another writer already rotated, our handle points at a segment: just re-open.
        if (!sameInode || this.rotator.rotateFileWithLock(this.filePath, this.now(), lock)) {
          this.close();
          reopened = true;
        }
      } finally { lock.release() }
    }
    // Busy peer or failed rotation: keep appending and retry after another
    // rotateAtBytes of output instead of paying for a lock on every line.
    if (!reopened) this.knownBytes = 0;
  }

  private openDescriptor(): number {
    if (this.descriptor !== undefined) return this.descriptor;
    const directory = path.dirname(this.filePath);
    this.fileSystem.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirStat = this.fileSystem.lstatSync(directory);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error('Unsafe diagnostic log directory');

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const descriptor = this.fileSystem.openSync(
      this.filePath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | noFollow, 0o600,
    );
    try {
      const opened = this.fileSystem.fstatSync(descriptor);
      const current = this.regularFileStat(this.filePath);
      if (!opened.isFile() || opened.nlink !== 1 || !current
        || current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error('Unsafe diagnostic log file');
      }
      this.descriptor = descriptor;
      this.descriptorIdentity = { dev: opened.dev, ino: opened.ino };
      this.knownBytes = opened.size;
      return descriptor;
    } catch (error) {
      try { this.fileSystem.closeSync(descriptor) } catch { /* nothing else to release */ }
      throw error;
    }
  }

  private writeAll(descriptor: number, payload: Buffer): void {
    let offset = 0;
    while (offset < payload.length) {
      const written = this.fileSystem.writeSync(descriptor, payload, offset, payload.length - offset);
      if (written <= 0) throw new Error('Diagnostic log write made no progress');
      offset += written;
    }
  }

  private regularFileStat(filePath: string): fs.Stats | undefined {
    try {
      const stat = this.fileSystem.lstatSync(filePath);
      return stat.isFile() && !stat.isSymbolicLink() ? stat : undefined;
    } catch { return undefined }
  }

  private boundPayload(payload: Buffer): Buffer {
    if (payload.length <= this.maxEntryBytes) return payload;
    if (TRUNCATION_SUFFIX.length >= this.maxEntryBytes) return TRUNCATION_SUFFIX.subarray(0, this.maxEntryBytes);
    return Buffer.concat([payload.subarray(0, this.maxEntryBytes - TRUNCATION_SUFFIX.length), TRUNCATION_SUFFIX]);
  }
}

/**
 * Allowlisted application logs rotate by size (the historical 500 KiB
 * segment) so expiry can age them out segment by segment. Other topics are
 * plain append-only files and keep their pre-existing startup rotation.
 */
export class ApplicationDiagnosticLogFileWriter extends DiagnosticLogFileWriter {
  static isApplicationLog(filePath: string): boolean {
    const basename = path.basename(path.resolve(filePath));
    return APPLICATION_DIAGNOSTIC_LOG_NAMES.includes(basename as (typeof APPLICATION_DIAGNOSTIC_LOG_NAMES)[number]);
  }

  constructor(filePath: string, options: Omit<DiagnosticLogFileWriterOptions, 'rotateAtBytes'> = {}) {
    super(filePath, {
      ...options,
      rotateAtBytes: ApplicationDiagnosticLogFileWriter.isApplicationLog(filePath) ? APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES : undefined,
    });
  }
}

export { DiagnosticLogWriteStream } from './DiagnosticLogWriteStream';
