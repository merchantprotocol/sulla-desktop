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
export const DIAGNOSTIC_LOG_ROTATION_INTERVAL_MS = 60 * 60 * 1000;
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

/** Global agent/conversation diagnostics only; transcript and index files are deliberately absent. */
export const CONVERSATION_DIAGNOSTIC_LOG_TOPICS = [
  'websocket', 'chat', 'frontend-graph', 'persona', 'dispatcher', 'playbook-debug', 'http-server', 'agent-vm-exec', 'extensions',
] as const;
export const CONVERSATION_DIAGNOSTIC_LOG_NAMES = CONVERSATION_DIAGNOSTIC_LOG_TOPICS.map(topic => `${ topic }.log`);

const SAFE_LOG_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.log$/;
const RESERVATION_ATTEMPTS = 4;
const TRUNCATION_SUFFIX = Buffer.from('\n...[diagnostic log entry truncated]\n', 'utf8');

export interface DiagnosticLogFileWriterOptions {
  fileSystem?: typeof fs;
  now?: () => number;
  maxBytes?: number;
  rotationIntervalMs?: number;
  segmentId?: () => string;
}

/** Per-path mkdir lock shared by writers, rotators and expiry before file mutation. */
export class DiagnosticLogPathLock {
  private readonly filePath: string;
  private readonly lockRoot: string;
  private readonly lockDirectory: string;
  private acquired = false;

  constructor(filePath: string, private readonly fileSystem: typeof fs = fs) {
    this.filePath = path.resolve(filePath);
    const marker = `${ path.sep }${ DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY }${ path.sep }`;
    const markerIndex = this.filePath.lastIndexOf(marker);
    const root = markerIndex >= 0 ? this.filePath.slice(0, markerIndex) : path.dirname(this.filePath);
    this.lockRoot = path.join(root, '.sulla-diagnostic-locks');
    const key = createHash('sha256').update(this.filePath).digest('hex');
    this.lockDirectory = path.join(this.lockRoot, key);
  }

  acquire(): boolean {
    try {
      this.fileSystem.mkdirSync(this.lockRoot, { recursive: true, mode: 0o700 });
      const rootStat = this.fileSystem.lstatSync(this.lockRoot);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
      this.fileSystem.mkdirSync(this.lockDirectory, { mode: 0o700 });
      this.acquired = true;
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  }

  isHeldFor(filePath: string): boolean {
    return this.acquired && this.filePath === path.resolve(filePath);
  }

  release(): void {
    if (!this.acquired) return;
    this.acquired = false;
    try { this.fileSystem.rmdirSync(this.lockDirectory) } catch { /* leave an unexpected lock path untouched */ }
  }
}

/** Renames one closed active diagnostic file to a unique timestamped segment. */
export class DiagnosticLogSegmentRotator {
  constructor(
    private readonly fileSystem: typeof fs = fs,
    private readonly now: () => number = Date.now,
    private readonly segmentId: () => string = randomUUID,
    private readonly maxSegmentBytes = DIAGNOSTIC_LOG_MAX_BYTES,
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

  /** Create the writer-owned topic directory used by expiry as its ownership registry. */
  ensureTopicDirectory(activePath: string): boolean {
    const resolved = path.resolve(activePath);
    if (!SAFE_LOG_BASENAME.test(path.basename(resolved)) || !this.isSafeDirectory(path.dirname(resolved))) return false;
    const segmentsRoot = path.join(path.dirname(resolved), DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY);
    const stem = path.basename(resolved, '.log');
    return this.ensureDirectory(segmentsRoot) && this.ensureDirectory(path.join(segmentsRoot, stem));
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
      // destination lock through rename and post-rename capping so expiry
      // cannot unlink while the rotator is still finalizing the segment.
      const destinationLock = new DiagnosticLogPathLock(destination, this.fileSystem);
      if (!destinationLock.acquire()) {
        this.removeEmptyDirectory(segmentDirectory);
        return undefined;
      }
      try {
        this.fileSystem.renameSync(resolved, destination);
        const moved = this.regularFileStat(destination);
        if (!moved || moved.dev !== before.dev || moved.ino !== before.ino) return undefined;
        this.capSegment(destination, moved);
        return destination;
      } catch {
        this.removeEmptyDirectory(segmentDirectory);
        return undefined;
      } finally { destinationLock.release() }
    }
    return undefined;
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

  private regularFileStat(filePath: string): fs.Stats | undefined {
    try {
      const stat = this.fileSystem.lstatSync(filePath);
      return stat.isFile() && !stat.isSymbolicLink() ? stat : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return undefined;
    }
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

  /** Keep oversized prior active files within the same per-segment byte ceiling as new writes. */
  private capSegment(filePath: string, expected: fs.Stats): void {
    if (!Number.isSafeInteger(this.maxSegmentBytes) || this.maxSegmentBytes < 1) return;
    let descriptor: number | undefined;
    try {
      const noFollow = fs.constants.O_NOFOLLOW ?? 0;
      descriptor = this.fileSystem.openSync(filePath, fs.constants.O_RDWR | noFollow);
      const opened = this.fileSystem.fstatSync(descriptor);
      if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino
        || opened.nlink !== 1 || opened.size !== expected.size) return;

      const pathStat = this.regularFileStat(filePath);
      if (!pathStat || pathStat.dev !== expected.dev || pathStat.ino !== expected.ino) return;
      if ((opened.mode & 0o077) !== 0) this.fileSystem.fchmodSync(descriptor, 0o600);
      if (opened.size <= this.maxSegmentBytes) return;

      const buffer = Buffer.alloc(this.maxSegmentBytes);
      const bytesRead = this.fileSystem.readSync(descriptor, buffer, 0, buffer.length, opened.size - buffer.length);
      if (bytesRead !== buffer.length) return;
      const newline = buffer.indexOf('\n');
      const retained = newline >= 0 ? buffer.subarray(newline + 1) : buffer;

      const current = this.fileSystem.fstatSync(descriptor);
      const currentPath = this.regularFileStat(filePath);
      if (!current.isFile() || current.dev !== expected.dev || current.ino !== expected.ino
        || current.nlink !== 1 || current.size !== expected.size || !currentPath
        || currentPath.dev !== expected.dev || currentPath.ino !== expected.ino) return;
      this.fileSystem.ftruncateSync(descriptor, 0);
      let offset = 0;
      while (offset < retained.length) {
        const written = this.fileSystem.writeSync(descriptor, retained, offset, retained.length - offset, offset);
        if (written <= 0) return;
        offset += written;
      }
      this.fileSystem.ftruncateSync(descriptor, retained.length);
    } catch {
      // A segment that cannot be safely bounded remains available; never fail its writer after rotation.
    } finally {
      if (descriptor !== undefined) {
        try { this.fileSystem.closeSync(descriptor) } catch { /* the segment remains safely named */ }
      }
    }
  }
}

/**
 * Append-only diagnostic writer. Files are opened with O_NOFOLLOW for each
 * write, so a symlink or a replaced active path is never followed. Rotation
 * occurs on the first write after restart, after an hour, or before crossing
 * the configured byte ceiling.
 */
export class DiagnosticLogFileWriter {
  static readonly maxBytes = DIAGNOSTIC_LOG_MAX_BYTES;
  static readonly rotationIntervalMs = DIAGNOSTIC_LOG_ROTATION_INTERVAL_MS;

  private readonly filePath: string;
  private readonly fileSystem: typeof fs;
  private readonly now: () => number;
  private readonly maxBytes: number;
  private readonly rotationIntervalMs: number;
  private readonly rotator: DiagnosticLogSegmentRotator;
  private segmentStartedAt: number;
  private firstWrite = true;
  private fallbackSegmentPath: string | undefined;
  private readonly fallbackInstanceId = randomUUID();
  private fallbackSegmentSequence = 0;

  constructor(filePath: string, options: DiagnosticLogFileWriterOptions = {}) {
    this.filePath = path.resolve(filePath);
    if (!SAFE_LOG_BASENAME.test(path.basename(this.filePath))) throw new Error('Invalid diagnostic log filename');
    this.fileSystem = options.fileSystem ?? fs;
    this.now = options.now ?? Date.now;
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DIAGNOSTIC_LOG_MAX_BYTES));
    this.rotationIntervalMs = Math.max(1, Math.floor(options.rotationIntervalMs ?? DIAGNOSTIC_LOG_ROTATION_INTERVAL_MS));
    this.rotator = new DiagnosticLogSegmentRotator(
      this.fileSystem,
      this.now,
      options.segmentId,
      this.maxBytes,
    );
    this.segmentStartedAt = this.now();
  }

  append(contents: string | Buffer): void {
    const now = this.now();
    const payload = this.boundPayload(Buffer.isBuffer(contents) ? contents : Buffer.from(contents));
    this.ensureWritableDirectory();

    const lock = new DiagnosticLogPathLock(this.filePath, this.fileSystem);
    if (!lock.acquire()) {
      // A peer owns the active path. Preserve this event in a private immutable
      // segment rather than racing its rotation or dropping the diagnostic row.
      this.appendToFallbackSegment(payload, now);
      return;
    }
    try { this.appendUnderLock(payload, now, lock) } finally { lock.release() }
  }

  /** Finish a conversation-owned diagnostic file after its lifecycle is closed. */
  closeSegment(): void {
    const lock = new DiagnosticLogPathLock(this.filePath, this.fileSystem);
    if (!lock.acquire()) throw new Error('Diagnostic log writer is busy');
    try {
      const active = this.safeActiveStat();
      if (!active || active.size === 0) return;
      const now = this.now();
      if (!this.rotator.rotateFileWithLock(this.filePath, now, lock)) throw new Error('Failed to close diagnostic log segment');
      this.segmentStartedAt = now;
      this.firstWrite = true;
    } finally { lock.release() }
  }

  private appendUnderLock(payload: Buffer, now: number, lock: DiagnosticLogPathLock): void {
    const active = this.safeActiveStat();
    const rotationDue = active && active.size > 0
      && (this.firstWrite || now - this.segmentStartedAt >= this.rotationIntervalMs || active.size + payload.length > this.maxBytes);
    if (rotationDue) {
      if (!this.rotator.rotateFileWithLock(this.filePath, now, lock)) {
        this.appendToFallbackSegment(payload, now);
        return;
      }
      this.segmentStartedAt = now;
    } else if (now - this.segmentStartedAt >= this.rotationIntervalMs) {
      this.segmentStartedAt = now;
    }

    this.appendToActive(payload);
    this.firstWrite = false;
  }

  private ensureWritableDirectory(): void {
    const directory = path.dirname(this.filePath);
    this.fileSystem.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = this.fileSystem.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !this.rotator.ensureTopicDirectory(this.filePath)) {
      throw new Error('Unsafe diagnostic log directory');
    }
  }

  private appendToFallbackSegment(payload: Buffer, now: number): void {
    if (this.fallbackSegmentPath && this.tryAppendToFallbackSegment(this.fallbackSegmentPath, payload)) return;
    this.fallbackSegmentPath = undefined;

    if (!this.rotator.ensureTopicDirectory(this.filePath)) throw new Error('Unsafe diagnostic log segment directory');
    const topicRoot = path.join(path.dirname(this.filePath), DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, path.basename(this.filePath, '.log'));
    const timestamp = new Date(Number.isFinite(now) ? now : this.now()).toISOString().replace(/[:.]/g, '-');
    for (let attempt = 0; attempt < RESERVATION_ATTEMPTS; attempt += 1) {
      const id = `${ process.pid }-${ this.fallbackInstanceId }-${ this.fallbackSegmentSequence++ }`;
      const directory = path.join(topicRoot, `${ timestamp }-${ id }`);
      try { this.fileSystem.mkdirSync(directory, { mode: 0o700 }) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      const segmentPath = path.join(directory, path.basename(this.filePath));
      const lock = new DiagnosticLogPathLock(segmentPath, this.fileSystem);
      if (!lock.acquire()) { this.removeEmptyDirectory(directory); continue }
      let descriptor: number | undefined;
      try {
        const noFollow = fs.constants.O_NOFOLLOW ?? 0;
        descriptor = this.fileSystem.openSync(segmentPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
        this.writeAll(descriptor, payload);
        const opened = this.fileSystem.fstatSync(descriptor);
        const currentPath = this.regularFileStat(segmentPath);
        if (!opened.isFile() || opened.nlink !== 1 || opened.size > this.maxBytes || !currentPath
          || currentPath.dev !== opened.dev || currentPath.ino !== opened.ino) {
          throw new Error('Unsafe fallback diagnostic segment');
        }
        this.fallbackSegmentPath = segmentPath;
        return;
      } finally {
        if (descriptor !== undefined) this.fileSystem.closeSync(descriptor);
        lock.release();
      }
    }
    throw new Error('Could not reserve a fallback diagnostic segment');
  }

  private tryAppendToFallbackSegment(segmentPath: string, payload: Buffer): boolean {
    const lock = new DiagnosticLogPathLock(segmentPath, this.fileSystem);
    if (!lock.acquire()) return false;
    let descriptor: number | undefined;
    try {
      const before = this.regularFileStat(segmentPath);
      if (!before || before.nlink !== 1 || before.size + payload.length > this.maxBytes) return false;
      const noFollow = fs.constants.O_NOFOLLOW ?? 0;
      descriptor = this.fileSystem.openSync(segmentPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | noFollow);
      const opened = this.fileSystem.fstatSync(descriptor);
      const currentPath = this.regularFileStat(segmentPath);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino
        || opened.size !== before.size || !currentPath || currentPath.dev !== opened.dev || currentPath.ino !== opened.ino) return false;
      this.writeAll(descriptor, payload);
      const after = this.fileSystem.fstatSync(descriptor);
      return after.isFile() && after.dev === opened.dev && after.ino === opened.ino
        && after.nlink === 1 && after.size <= this.maxBytes;
    } catch {
      return false;
    } finally {
      if (descriptor !== undefined) {
        try { this.fileSystem.closeSync(descriptor) } catch { /* preserve the existing segment */ }
      }
      lock.release();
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

  private removeEmptyDirectory(directory: string): void {
    try { this.fileSystem.rmdirSync(directory) } catch { /* leave unexpected contents untouched */ }
  }

  sync(): void {
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0);
    let descriptor: number;
    try { descriptor = this.fileSystem.openSync(this.filePath, flags) } catch { return }
    try {
      const stat = this.fileSystem.fstatSync(descriptor);
      if (stat.isFile()) this.fileSystem.fsyncSync(descriptor);
    } finally {
      this.fileSystem.closeSync(descriptor);
    }
  }

  private regularFileStat(filePath: string): fs.Stats | undefined {
    try {
      const stat = this.fileSystem.lstatSync(filePath);
      return stat.isFile() && !stat.isSymbolicLink() ? stat : undefined;
    } catch { return undefined }
  }

  private safeActiveStat(): fs.Stats | undefined {
    try {
      const stat = this.fileSystem.lstatSync(this.filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe diagnostic log path');
      return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private appendToActive(payload: Buffer): void {
    const directory = path.dirname(this.filePath);
    this.fileSystem.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirStat = this.fileSystem.lstatSync(directory);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error('Unsafe diagnostic log directory');

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    let descriptor: number | undefined;
    let openedStat: fs.Stats | undefined;
    for (let attempt = 0; attempt < RESERVATION_ATTEMPTS; attempt += 1) {
      const before = this.safeActiveStat();
      const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | noFollow
        | (before ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL);
      try {
        descriptor = this.fileSystem.openSync(this.filePath, flags, 0o600);
      } catch (error) {
        // Another writer may have created the active path between lstat/open.
        // Re-inspect it rather than opening a path that appeared unexpectedly.
        if (!before && (error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      let current: fs.Stats | undefined;
      try {
        openedStat = this.fileSystem.fstatSync(descriptor);
        current = this.safeActiveStat();
      } catch (error) {
        this.fileSystem.closeSync(descriptor);
        descriptor = undefined;
        throw error;
      }
      if (openedStat.isFile() && openedStat.nlink === 1 && current && openedStat.dev === current.dev && openedStat.ino === current.ino
        && (!before || (before.dev === openedStat.dev && before.ino === openedStat.ino))) break;
      this.fileSystem.closeSync(descriptor);
      descriptor = undefined;
      throw new Error('Diagnostic log path changed while opening');
    }
    if (descriptor === undefined || !openedStat?.isFile()) throw new Error('Could not safely open diagnostic log file');

    try {
      let offset = 0;
      while (offset < payload.length) {
        const written = this.fileSystem.writeSync(descriptor, payload, offset, payload.length - offset);
        if (written <= 0) throw new Error('Diagnostic log write made no progress');
        offset += written;
      }
    } finally {
      this.fileSystem.closeSync(descriptor);
    }
  }

  private boundPayload(payload: Buffer): Buffer {
    if (payload.length <= this.maxBytes) return payload;
    if (TRUNCATION_SUFFIX.length >= this.maxBytes) return TRUNCATION_SUFFIX.subarray(0, this.maxBytes);
    return Buffer.concat([payload.subarray(0, this.maxBytes - TRUNCATION_SUFFIX.length), TRUNCATION_SUFFIX]);
  }
}

/** Applies the historical bound only to explicitly owned application log names. */
export class ApplicationDiagnosticLogFileWriter extends DiagnosticLogFileWriter {
  constructor(filePath: string, options: Omit<DiagnosticLogFileWriterOptions, 'maxBytes'> = {}) {
    const basename = path.basename(path.resolve(filePath));
    const historicallyCapped = APPLICATION_DIAGNOSTIC_LOG_NAMES.includes(basename as (typeof APPLICATION_DIAGNOSTIC_LOG_NAMES)[number]);
    super(filePath, {
      ...options,
      maxBytes: historicallyCapped ? APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES : DIAGNOSTIC_LOG_MAX_BYTES,
    });
  }
}

export { DiagnosticLogWriteStream } from './DiagnosticLogWriteStream';

