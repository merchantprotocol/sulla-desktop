// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs/promises';
import path from 'node:path';

import type { AgentTranscriptRepositoryPort } from '../database/models/AgentTranscriptRepository';
import type { AgentTranscriptIngestor, TranscriptLogger } from './AgentTranscriptIngestor';

export interface AgentTranscriptBackfillCounts {
  files: number;
  lines: number;
  inserted: number;
  skipped: number;
  malformed: number;
  errors: number;
  pausedForDisk?: boolean;
  pausedForCapacity?: boolean;
}

export class AgentTranscriptBackfillService {
  constructor(
    private readonly logsDir: string,
    private readonly ingestor: AgentTranscriptIngestor,
    private readonly repository: Pick<AgentTranscriptRepositoryPort, 'getCursor' | 'listCursors' | 'listConversationLogFiles' | 'deleteCursor'>,
    private readonly logger: TranscriptLogger,
    private readonly clock: { now(): Date },
  ) {}

  async backfill(days = 30): Promise<AgentTranscriptBackfillCounts> {
    const windowDays = Number.isFinite(days) && days > 0 ? Math.floor(days) : 30;
    const cutoffMs = this.clock.now().getTime() - windowDays * 24 * 60 * 60 * 1000;
    return this.scan(cutoffMs);
  }

  async scanRecovery(): Promise<AgentTranscriptBackfillCounts> {
    const cutoffMs = this.clock.now().getTime() - 30 * 24 * 60 * 60 * 1000;
    return this.scan(cutoffMs);
  }

  private async scan(cutoffMs: number): Promise<AgentTranscriptBackfillCounts> {
    const counts: AgentTranscriptBackfillCounts = {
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
        if (!item.pending && stat.mtimeMs < cutoffMs) continue;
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
        let pausedForStorage = false;
        do {
          const drained = await this.ingestor.drainThread(threadId, item.file);
          counts.lines += drained.lines;
          counts.inserted += drained.inserted;
          counts.skipped += drained.skipped;
          counts.malformed += drained.malformed;
          if (drained.pausedForDisk || drained.pausedForCapacity) {
            counts.pausedForDisk ||= drained.pausedForDisk;
            counts.pausedForCapacity ||= drained.pausedForCapacity;
            pausedForStorage = true;
            break;
          }
          hasMore = drained.hasMore;
        } while (hasMore);

        if (pausedForStorage) break;

        if (item.pending) {
          const updatedCursor = await this.repository.getCursor(threadId);
          const finalStat = await fs.stat(item.file);
          const finalIdentity = `${ finalStat.dev }:${ finalStat.ino }:${ finalStat.birthtimeMs }`;
          if (this.isFullyIngested(updatedCursor, finalIdentity, finalStat.size)) {
            await this.cleanupPendingFile(threadId, finalIdentity, item.file, updatedCursor);
          } else {
            counts.errors += 1;
            this.logger.warn(`[AgentTranscriptBackfill] Pending transcript remains incomplete (${ threadId })`);
          }
        }
      } catch (error) {
        counts.errors += 1;
        const errorName = error instanceof Error ? error.name : 'UnknownError';
        this.logger.error(`[AgentTranscriptBackfill] Failed to drain transcript file (${ errorName })`);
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
