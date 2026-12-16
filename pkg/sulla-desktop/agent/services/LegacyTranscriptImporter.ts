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

/** Remembers when this install switched to direct writes, and whether the automatic import finished. */
export interface LegacyTranscriptImportMarker {
  /** Files last modified before this moment were written by the old file-ingest logger. */
  cutoverMs: number;
  completed: boolean;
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
      return typeof parsed.cutoverMs === 'number' && Number.isFinite(parsed.cutoverMs)
        ? { cutoverMs: parsed.cutoverMs, completed: parsed.completed === true }
        : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async write(marker: LegacyTranscriptImportMarker): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(marker), 'utf8');
  }
}

/**
 * One-time importer for transcripts written by older installs, which logged
 * every agent conversation to <logs>/conv_<id>.jsonl and fed Postgres from
 * those files (with a transcript-pending/ recovery folder).
 *
 * It only writes into Postgres; it is never a history reader. It imports
 * only files last modified before this install's cutover to direct writes,
 * so the training-log export (also conv_*.jsonl) is never imported. Root
 * conv_*.jsonl files are never deleted or changed; a transcript-pending file
 * is removed only after every line of it is saved.
 *
 * Runs automatically once (`importOnce`, on the first Postgres availability,
 * until it completes) and on request through meta/backfill_agent_transcripts.
 */
export class LegacyTranscriptImporter {
  private running: Promise<LegacyTranscriptImportCounts> | null = null;

  constructor(
    private readonly logsDir: string,
    private readonly ingestor: AgentTranscriptIngestor,
    private readonly repository: Pick<AgentTranscriptRepositoryPort, 'getCursor' | 'listCursors' | 'listConversationLogFiles' | 'deleteCursor'>,
    private readonly markerStore: LegacyTranscriptImportMarkerStore,
    private readonly logger: TranscriptLogger,
    private readonly clock: { now(): Date },
  ) {}

  /** Records the cutover on the first run of the direct writer; later runs keep the first value. */
  async cutover(): Promise<LegacyTranscriptImportMarker> {
    const existing = await this.markerStore.read();
    if (existing) return existing;
    const marker = { cutoverMs: this.clock.now().getTime(), completed: false };
    await this.markerStore.write(marker);
    return marker;
  }

  /** The automatic import: leftovers from older installs, once, until it completes. */
  async importOnce(): Promise<LegacyTranscriptImportCounts | null> {
    const marker = await this.cutover();
    if (marker.completed) return null;
    const counts = await this.serialize(() => this.scan(Number.NEGATIVE_INFINITY, marker.cutoverMs));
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
    return this.serialize(() => this.scan(cutoffMs, marker.cutoverMs));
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

  private async scan(cutoffMs: number, cutoverMs: number): Promise<LegacyTranscriptImportCounts> {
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
        // Root files changed after the cutover are training-log exports, not legacy transcripts.
        if (!item.pending && (stat.mtimeMs < cutoffMs || stat.mtimeMs >= cutoverMs)) continue;
        const fileIdentity = `${ stat.dev }:${ stat.ino }:${ stat.birthtimeMs }`;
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
          && threadCursor.byte_offset === stat.size) continue;

        counts.files += 1;
        let hasMore: boolean;
        let pausedForDisk = false;
        do {
          const drained = await this.ingestor.drainThread(threadId, item.file);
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
          const finalIdentity = `${ finalStat.dev }:${ finalStat.ino }:${ finalStat.birthtimeMs }`;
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
      await this.repository.deleteCursor(threadId, fileIdentity);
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
