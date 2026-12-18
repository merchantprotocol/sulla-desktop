File: pkg/sulla-desktop/agent/services/LegacyTranscriptImporter.ts
Size: 15266 bytes
SHA: 9ccaee228f465f2e41cfcc6c0ad606558b9b7764
Encoding: base64
Ref: epic/release-1-8-3-prep

Content:
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs/promises';
import path from 'node:path';

import type { AgentTranscriptRepositoryPort } from '../database/models/AgentTranscriptRepository';
import type { AgentTranscriptIngestor, TranscriptLogger } from './AgentTranscriptIngestor';

export interface LegacyTranscriptImportCounts {
  files: number;
  lines: number;
  inserted: number;
  skipped: number;
  malformed: number;
  errors: number;
  pausedForDisk?: boolean;
}

/** One older-install transcript file as it was at cutover. */
export interface LegacyTranscriptFileRecord {
  /** Size in bytes at cutover; the import never reads past it. */
  size: number;
  /** `dev:ino:birthtimeMs` at cutover; a different file under the same name is not imported. */
  identity: string;
}

/** Remembers when this install switched to direct writes, and whether the automatic import finished. */
export interface LegacyTranscriptImportMarker {
  /** When this install switched to direct writes. */
  cutoverMs: number;
  completed: boolean;
  /**
   * Every root conv_*.jsonl file that existed at cutover, by file name. Only
   * these files (the same file, by identity) are imported, each only up to its
   * recorded size, whatever their mtime later: the training-log export may
   * append to the same conv_<id>.jsonl, or recreate one the user deleted, and
   * that text is never imported. Absent in markers written before sizes were
   * recorded; then a file's mtime before cutover decides, as before.
   */
  files?: Record<string, LegacyTranscriptFileRecord>;
}

export interface LegacyTranscriptImportMarkerStore {
  read(): Promise<LegacyTranscriptImportMarker | null>;
  write(marker: LegacyTranscriptImportMarker): Promise<void>;
}

/** Keeps the marker as a small JSON file in the transcript spool folder. */
export class FileLegacyTranscriptImportMarkerStore implements LegacyTranscriptImportMarkerStore {
  constructor(private readonly filePath: string) {}

  async read(): Promise<LegacyTranscriptImportMarker | null> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as Partial<LegacyTranscriptImportMarker>;
      if (typeof parsed.cutoverMs !== 'number' || !Number.isFinite(parsed.cutoverMs)) return null;
      const marker: LegacyTranscriptImportMarker = { cutoverMs: parsed.cutoverMs, completed: parsed.completed === true };
      const files = this.parseFiles(parsed.files);
      if (files) marker.files = files;
      return marker;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  /** Replaces the marker atomically (temporary file + rename), so a crash never leaves a torn one. */
  async write(marker: LegacyTranscriptImportMarker): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${ this.filePath }.tmp`;
    await fs.writeFile(temporary, JSON.stringify(marker), 'utf8');
    await fs.rename(temporary, this.filePath);
  }

  private parseFiles(value: unknown): Record<string, LegacyTranscriptFileRecord> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const files: Record<string, LegacyTranscriptFileRecord> = {};
    for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
      const record = entry && typeof entry === 'object' ? entry as Partial<LegacyTranscriptFileRecord> : null;
      if (typeof record?.size === 'number' && Number.isFinite(record.size) && record.size >= 0 && typeof record.identity === 'string') {
        files[name] = { size: record.size, identity: record.identity };
      }
    }
    return files;
  }
}

/**
 * One-time importer for transcripts written by older installs, which logged
 * every agent conversation to <logs>/conv_<id>.jsonl and fed Postgres from
 * those files (with a transcript-pending/ recovery folder).
 *
 * It only writes into Postgres; it is never a history reader. At cutover it
 * records every root conv_*.jsonl file with its size, and later imports only
 * those files, each only up to that size, so whatever the training-log export
 * (same folder and name by default) appends afterwards is never imported and
 * never hides the older history. Root conv_*.jsonl files are never deleted or
 * changed; a transcript-pending file is removed only after every line of it
 * is saved. Its file cursor is then released; the thread's wallet state in
 * that cursor row is kept.
 *
 * Runs automatically once (`importOnce`, on the first Postgres availability,
 * until it completes) and on request through meta/backfill_agent_transcripts.
 */
export class LegacyTranscriptImporter {
  private running: Promise<LegacyTranscriptImportCounts> | null = null;

  constructor(
    private readonly logsDir: string,
    private readonly ingestor: AgentTranscriptIngestor,
    private readonly repository: Pick<AgentTranscriptRepositoryPort, 'getCursor' | 'listCursors' | 'listConversationLogFiles' | 'releaseFileCursor'>,
    private readonly markerStore: LegacyTranscriptImportMarkerStore,
    private readonly logger: TranscriptLogger,
    private readonly clock: { now(): Date },
  ) {}

  /**
   * Records the cutover on the first run of the direct writer, with every
   * root conv_*.jsonl file, its size and identity; later runs keep the first
   * record.
   * Must settle before the training-log export's first append (the runtime
   * gates the export on it).
   */
  async cutover(): Promise<LegacyTranscriptImportMarker> {
    const existing = await this.markerStore.read();
    if (existing) return existing;
    const marker: LegacyTranscriptImportMarker = {
      cutoverMs: this.clock.now().getTime(),
      completed: false,
      files: await this.legacyFileSizes(),
    };
    await this.markerStore.write(marker);
    return marker;
  }

  private async legacyFileSizes(): Promise<Record<string, LegacyTranscriptFileRecord>> {
    const files: Record<string, LegacyTranscriptFileRecord> = {};
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(this.logsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return files;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^conv_.+\.jsonl$/.test(entry.name)) continue;
      try {
        const stat = await fs.stat(path.join(this.logsDir, entry.name));
        files[entry.name] = { size: stat.size, identity: this.fileIdentity(stat) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return files;
  }

  /** The automatic import: leftovers from older installs, once, until it completes. */
  async importOnce(): Promise<LegacyTranscriptImportCounts | null> {
    const marker = await this.cutover();
    if (marker.completed) return null;
    const counts = await this.serialize(() => this.scan(Number.NEGATIVE_INFINITY, marker));
    if (counts.errors === 0 && !counts.pausedForDisk) {
      await this.markerStore.write({ ...marker, completed: true });
      if (counts.files > 0) this.logger.warn(`[LegacyTranscriptImporter] Imported ${ counts.inserted } rows from ${ counts.files } older transcript file(s)`);
    }
    return counts;
  }

  /** On request: older-install files modified in the last `days` days. */
  async backfill(days = 30): Promise<LegacyTranscriptImportCounts> {
    const windowDays = Number.isFinite(days) && days > 0 ? Math.floor(days) : 30;
    const cutoffMs = this.clock.now().getTime() - windowDays * 24 * 60 * 60 * 1000;
    const marker = await this.cutover();
    return this.serialize(() => this.scan(cutoffMs, marker));
  }

  private async serialize(run: () => Promise<LegacyTranscriptImportCounts>): Promise<LegacyTranscriptImportCounts> {
    while (this.running) await this.running.catch(() => undefined);
    const current = run();
    this.running = current;
    try {
      return await current;
    } finally {
      if (this.running === current) this.running = null;
    }
  }

  private async scan(cutoffMs: number, marker: LegacyTranscriptImportMarker): Promise<LegacyTranscriptImportCounts> {
    const counts: LegacyTranscriptImportCounts = {
      files: 0, lines: 0, inserted: 0, skipped: 0, malformed: 0, errors: 0,
    };
    if (!await this.ingestor.canIngest()) {
      counts.pausedForDisk = true;
      return counts;
    }
    let rootEntries: import('node:fs').Dirent[];
    try {
      rootEntries = await fs.readdir(this.logsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return counts;
      throw error;
    }

    const pendingDir = path.join(this.logsDir, 'transcript-pending');
    let pendingEntries: import('node:fs').Dirent[] = [];
    try {
      pendingEntries = await fs.readdir(pendingDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const cursorRows = await this.repository.listCursors();
    const cursorsByPath = new Map(cursorRows.map(cursor => [path.resolve(cursor.log_file), cursor]));
    const cursorsByThread = new Map(cursorRows.map(cursor => [cursor.thread_id, cursor]));
    const threadByPath = new Map((await this.repository.listConversationLogFiles())
      .map(row => [path.resolve(row.log_file), row.thread_id]));
    const transcriptFiles = [
      ...rootEntries.filter(entry => entry.isFile() && /^conv_.+\.jsonl$/.test(entry.name))
        .map(entry => ({ file: path.join(this.logsDir, entry.name), pending: false })),
      ...pendingEntries.filter(entry => entry.isFile() && /^conv_.+\.jsonl$/.test(entry.name))
        .map(entry => ({ file: path.join(pendingDir, entry.name), pending: true })),
    ].sort((left, right) => left.file.localeCompare(right.file));

    for (const item of transcriptFiles) {
      try {
        const stat = await fs.stat(item.file);
        let endOffset: number | undefined;
        if (!item.pending) {
          if (stat.mtimeMs < cutoffMs) continue;
          const legacySize = this.legacySize(marker, path.basename(item.file), stat, this.fileIdentity(stat));
          // Not an older install's file: a training-log export created after cutover.
          if (legacySize === null) continue;
          endOffset = Math.min(legacySize, stat.size);
        }
        const importEnd = endOffset ?? stat.size;
        const fileIdentity = this.fileIdentity(stat);
        const cursor = cursorsByPath.get(path.resolve(item.file))
          ?? this.cursorForPendingFile(item.file, cursorsByThread);
        const threadId = cursor?.thread_id
          ?? threadByPath.get(path.resolve(item.file))
          ?? this.threadIdFromFile(item.file);
        const threadCursor = cursor ?? cursorsByThread.get(threadId) ?? null;

        if (item.pending && this.isFullyIngested(threadCursor, fileIdentity, stat.size)) {
          await this.cleanupPendingFile(threadId, fileIdentity, item.file, threadCursor);
          continue;
        }
        if (threadCursor?.log_file === item.file
          && threadCursor.file_identity === fileIdentity
          && threadCursor.byte_offset >= importEnd
          && threadCursor.byte_offset <= stat.size) continue;

        counts.files += 1;
        let hasMore: boolean;
        let pausedForDisk = false;
        do {
          const drained = await this.ingestor.drainThread(threadId, item.file, endOffset);
          counts.lines += drained.lines;
          counts.inserted += drained.inserted;
          counts.skipped += drained.skipped;
          counts.malformed += drained.malformed;
          if (drained.pausedForDisk) {
            counts.pausedForDisk ||= drained.pausedForDisk;
            pausedForDisk = true;
            break;
          }
          hasMore = drained.hasMore;
        } while (hasMore);

        if (pausedForDisk) break;

        if (item.pending) {
          const updatedCursor = await this.repository.getCursor(threadId);
          const finalStat = await fs.stat(item.file);
          const finalIdentity = this.fileIdentity(finalStat);
          if (this.isFullyIngested(updatedCursor, finalIdentity, finalStat.size)) {
            await this.cleanupPendingFile(threadId, finalIdentity, item.file, updatedCursor);
          } else {
            counts.errors += 1;
            this.logger.warn(`[LegacyTranscriptImporter] Pending transcript remains incomplete (${ threadId })`);
          }
        }
      } catch (error) {
        counts.errors += 1;
        const errorName = error instanceof Error ? error.name : 'UnknownError';
        this.logger.error(`[LegacyTranscriptImporter] Failed to drain transcript file (${ errorName })`);
      }
    }
    return counts;
  }

  /** How much of a root file an older install wrote, or null when it is not one of theirs. */
  private legacySize(marker: LegacyTranscriptImportMarker, name: string, stat: { size: number; mtimeMs: number }, identity: string): number | null {
    if (marker.files) {
      const record = Object.prototype.hasOwnProperty.call(marker.files, name) ? marker.files[name] : null;
      return record && record.identity === identity ? record.size : null;
    }
    return stat.mtimeMs < marker.cutoverMs ? stat.size : null;
  }

  /** The same identity AgentTranscriptFileReader gives a file. */
  private fileIdentity(stat: { dev: number; ino: number; birthtimeMs: number }): string {
    return `${ stat.dev }:${ stat.ino }:${ stat.birthtimeMs }`;
  }

  private isFullyIngested(cursor: { file_identity: string; byte_offset: number } | null, fileIdentity: string, size: number): boolean {
    // An offset beyond EOF can mean the file shrank after the last successful
    // batch; only an exact EOF match proves the current generation is drained.
    return size === 0 || Boolean(cursor && cursor.file_identity === fileIdentity && cursor.byte_offset === size);
  }

  private async cleanupPendingFile(
    threadId: string,
    fileIdentity: string,
    logFile: string,
    cursor: { file_identity: string } | null,
  ): Promise<void> {
    if (cursor?.file_identity === fileIdentity) {
      await this.repository.releaseFileCursor(threadId, fileIdentity);
    }
    await fs.unlink(logFile).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }

  private cursorForPendingFile<T extends { thread_id: string; log_file: string }>(
    file: string,
    cursorsByThread: Map<string, T>,
  ): T | null {
    const threadId = this.pendingThreadId(file);
    return threadId ? cursorsByThread.get(threadId) ?? null : null;
  }

  private threadIdFromFile(file: string): string {
    return this.pendingThreadId(file) ?? path.basename(file).slice('conv_'.length, -'.jsonl'.length);
  }

  private pendingThreadId(file: string): string | null {
    const name = path.basename(file);
    const match = /^conv_pending-([0-9a-f]+)-\d+-\d+(?:-\d+)?\.jsonl$/i.exec(name);
    if (!match) return null;
    try { return Buffer.from(match[1], 'hex').toString('utf8') } catch { return null }
  }
}
