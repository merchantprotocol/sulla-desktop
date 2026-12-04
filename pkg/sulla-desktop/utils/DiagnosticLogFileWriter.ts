// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

export const DIAGNOSTIC_LOG_MAX_BYTES = 16 * 1024 * 1024;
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
  'websocket', 'chat', 'frontend-graph', 'persona', 'dispatcher', 'playbook-debug', 'http-server', 'extensions',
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

/**
 * Renames one closed active diagnostic file to a unique timestamped segment.
 * It never shifts or deletes older segments; policy-driven retention owns that.
 */
export class LogFileRotator {
  constructor(
    private readonly fileSystem: typeof fs = fs,
    private readonly now: () => number = Date.now,
    private readonly segmentId: () => string = randomUUID,
  ) {}

  rotateFile(activePath: string, at = this.now()): string | undefined {
    const resolved = path.resolve(activePath);
    if (!SAFE_LOG_BASENAME.test(path.basename(resolved)) || !this.isSafeDirectory(path.dirname(resolved))) return undefined;

    const before = this.regularFileStat(resolved);
    if (!before || before.size === 0) return undefined;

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
      try {
        this.fileSystem.renameSync(resolved, destination);
        const moved = this.regularFileStat(destination);
        if (!moved || moved.dev !== before.dev || moved.ino !== before.ino) return undefined;
        return destination;
      } catch {
        this.removeEmptyDirectory(segmentDirectory);
        return undefined;
      }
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
  private readonly rotator: LogFileRotator;
  private segmentStartedAt: number;
  private firstWrite = true;

  constructor(filePath: string, options: DiagnosticLogFileWriterOptions = {}) {
    this.filePath = path.resolve(filePath);
    if (!SAFE_LOG_BASENAME.test(path.basename(this.filePath))) throw new Error('Invalid diagnostic log filename');
    this.fileSystem = options.fileSystem ?? fs;
    this.now = options.now ?? Date.now;
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DIAGNOSTIC_LOG_MAX_BYTES));
    this.rotationIntervalMs = Math.max(1, Math.floor(options.rotationIntervalMs ?? DIAGNOSTIC_LOG_ROTATION_INTERVAL_MS));
    this.rotator = new LogFileRotator(this.fileSystem, this.now, options.segmentId);
    this.segmentStartedAt = this.now();
  }

  append(contents: string | Buffer): void {
    const now = this.now();
    const payload = this.boundPayload(Buffer.isBuffer(contents) ? contents : Buffer.from(contents));
    const active = this.safeActiveStat();

    const rotationDue = active && active.size > 0
      && (this.firstWrite || now - this.segmentStartedAt >= this.rotationIntervalMs || active.size + payload.length > this.maxBytes);
    if (rotationDue) {
      if (!this.rotator.rotateFile(this.filePath, now)) {
        // Do not silently grow a segment past the hard ceiling or keep writing
        // into an overdue segment when a safe atomic move could not be made.
        throw new Error('Failed to rotate active diagnostic log');
      }
      this.segmentStartedAt = now;
    } else if (now - this.segmentStartedAt >= this.rotationIntervalMs) {
      this.segmentStartedAt = now;
    }

    this.appendToActive(payload);
    this.firstWrite = false;
  }

  /** Finish a conversation-owned diagnostic file after its lifecycle is closed. */
  closeSegment(): void {
    const active = this.safeActiveStat();
    if (!active || active.size === 0) return;
    const now = this.now();
    if (!this.rotator.rotateFile(this.filePath, now)) throw new Error('Failed to close diagnostic log segment');
    this.segmentStartedAt = now;
    this.firstWrite = true;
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
      if (openedStat.isFile() && current && openedStat.dev === current.dev && openedStat.ino === current.ino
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

/** Writable facade shared by console loggers and child-process output pipes. */
export class DiagnosticLogWriteStream extends Writable {
  constructor(private readonly writer: DiagnosticLogFileWriter) {
    super({ decodeStrings: true });
  }

  _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      this.writer.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    } catch {
      // Diagnostics must not interrupt the operation being logged.
    }
    callback();
  }

  sync(): void {
    this.writer.sync();
  }
}
