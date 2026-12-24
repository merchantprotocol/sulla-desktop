// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Buffer } from 'node:buffer';

import type { TranscriptReadRecord, TranscriptReadRepositoryPort } from '../Repositories/TranscriptReadRepository';
import { PromptSnapshotReferenceResolver } from '../../services/PromptSnapshotReferenceResolver';

export interface TranscriptReadInput {
  jobId?: string;
  taskIndex?: number;
  threadId?: string;
  afterId?: string;
  limit?: number;
}

export interface TranscriptReadRow {
  id: string;
  threadId: string;
  fileIdentity: string;
  sourceOffset: string;
  lineSha256: string;
  eventAt: string | null;
  eventType: string | null;
  role: string | null;
  jobId: string | null;
  taskIndex: number | null;
  agentId: string | null;
  model: string | null;
  provider: string | null;
  rawEvent: unknown;
  rawEventError: string | null;
  rawLine: string;
  createdAt: string;
}

export interface TranscriptReadPage {
  rows: TranscriptReadRow[];
  nextAfterId: string | null;
  done: boolean;
}

export class TranscriptReadService {
  private static readonly DEFAULT_LIMIT = 200;
  private static readonly MAX_POSTGRES_BIGINT = BigInt('9223372036854775807');

  constructor(
    private readonly repository: TranscriptReadRepositoryPort,
    private readonly promptSnapshots: PromptSnapshotReferenceResolver = new PromptSnapshotReferenceResolver(),
  ) {}

  async read(input: TranscriptReadInput): Promise<TranscriptReadPage> {
    const threadId = this.normalizedIdentifier(input.threadId);
    const jobId = this.normalizedIdentifier(input.jobId);
    if (!threadId && !jobId) throw new Error('Provide a jobId or threadId to read a transcript.');

    const afterId = this.parseAfterId(input.afterId);
    const limit = this.parseLimit(input.limit);
    const fetchLimit = limit === Number.MAX_SAFE_INTEGER ? limit : limit + 1;
    const scannedRecords = threadId
      ? await this.repository.readByThreadId(threadId, afterId, fetchLimit)
      : await this.repository.readByJobTask(jobId!, this.parseTaskIndex(input.taskIndex), afterId, fetchLimit);
    // The SQL repository excludes these before LIMIT. Keep the service boundary
    // defensive for alternate repository implementations and test doubles.
    const records = scannedRecords.filter(record => !this.isInternalCliPromptSnapshot(record.raw_event));
    const hasMore = records.length > limit;
    const visibleRecords = records.slice(0, limit);
    const promptRows = visibleRecords.map(record => ({ threadId: record.thread_id, event: record.raw_event }));
    const missingSnapshots = this.promptSnapshots.missingSnapshots(promptRows);
    const storedSnapshots = missingSnapshots.length > 0
      ? await this.repository.readPromptSnapshots?.(missingSnapshots)
      : [];
    const snapshots = (storedSnapshots ?? []).map(snapshot => ({ threadId: snapshot.thread_id, event: snapshot.raw_event }));
    const resolvedRows = this.promptSnapshots.resolve(promptRows, snapshots);
    const rows = visibleRecords.map((record, index) => this.toRow({
      ...record,
      raw_event: resolvedRows[index]?.event ?? record.raw_event,
    }));

    return {
      rows,
      nextAfterId: rows.at(-1)?.id ?? null,
      done: !hasMore,
    };
  }

  private normalizedIdentifier(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    return value.trim() || undefined;
  }

  private parseTaskIndex(value: unknown): number {
    const taskIndex = value === undefined ? 0 : Number(value);
    if (!Number.isSafeInteger(taskIndex) || taskIndex < 0) throw new Error('taskIndex must be a non-negative integer.');
    return taskIndex;
  }

  private parseAfterId(value: unknown): string {
    if (value === undefined || value === null || value === '') return '0';
    if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('afterId must be a non-negative transcript row id.');
    const id = BigInt(value);
    if (id > TranscriptReadService.MAX_POSTGRES_BIGINT) throw new Error('afterId exceeds the transcript row id range.');
    return id.toString();
  }

  private parseLimit(value: unknown): number {
    if (value === undefined || value === null) return TranscriptReadService.DEFAULT_LIMIT;
    const limit = Number(value);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit must be a positive safe integer.');
    return limit;
  }

  private isInternalCliPromptSnapshot(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const event = value as Record<string, unknown>;
    return event.type === 'prompt_snapshot' && event.snapshotSource === 'cli_event_prompt';
  }

  private toRow(record: TranscriptReadRecord): TranscriptReadRow {
    return {
      id: record.id,
      threadId: record.thread_id,
      fileIdentity: record.file_identity,
      sourceOffset: record.source_offset,
      lineSha256: record.line_sha256,
      eventAt: record.event_at,
      eventType: record.event_type,
      role: record.role,
      jobId: record.job_id,
      taskIndex: record.task_index,
      agentId: record.agent_id,
      model: record.model,
      provider: record.provider,
      rawEvent: record.raw_event,
      rawEventError: record.raw_event_error,
      rawLine: record.raw_line !== null
        ? Buffer.from(record.raw_line, 'base64').toString('utf8')
        : JSON.stringify(record.raw_event ?? null),
      createdAt: record.ingested_at,
    };
  }
}
