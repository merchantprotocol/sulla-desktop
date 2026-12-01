// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTraceHistory, AgentTraceHistoryData } from '@pkg/agent/app/Services/AgentTraceHistory';
import type { AgentJob, AgentJobTask } from '@pkg/agent/tools/agents/jobRegistry';

import { createHash } from 'node:crypto';

import { AgentTaskTranscriptLogReader } from './AgentTaskTranscriptLogReader';
import { AgentTaskTranscriptTimelineMerger, type AgentTaskTranscriptMergePosition } from './AgentTaskTranscriptTimelineMerger';
import { LogSecretScrubber } from '@pkg/agent/services/LogSecretScrubber';
import type {
  AgentTaskTranscriptEntry,
  AgentTaskTranscriptNotice,
  AgentTaskTranscriptPage,
  AgentTaskTranscriptPageRequest,
  AgentTaskTranscriptPayloadRequest,
  AgentTaskTranscriptStatus,
  AgentTaskTranscriptTask,
} from './AgentTaskTranscriptTypes';

export type {
  AgentTaskTranscriptEntry,
  AgentTaskTranscriptNotice,
  AgentTaskTranscriptPage,
  AgentTaskTranscriptStatus,
  AgentTaskTranscriptTask,
  AgentTaskTranscriptTool,
} from './AgentTaskTranscriptTypes';

export interface AgentTaskTranscriptReaderDependencies {
  jobs: { job(id: string): Promise<AgentJob | undefined> };
  traceHistory: Pick<AgentTraceHistory, 'get'>;
  conversations: { getByThread(threadId: string): Promise<{ log_file?: string | null } | null> };
  logsDir(): string;
}

/** Read-only composition of a task's conversation log, steering, check-ins, and result. */
export class AgentTaskTranscriptReader {
  private static readonly DEFAULT_LIMIT = 200;
  private static readonly MAX_LIMIT = 1000;
  private readonly logReader: AgentTaskTranscriptLogReader;
  private readonly secrets: LogSecretScrubber;

  constructor(private readonly dependencies: AgentTaskTranscriptReaderDependencies, logReader?: AgentTaskTranscriptLogReader, secrets = new LogSecretScrubber()) {
    this.secrets = secrets;
    this.logReader = logReader ?? new AgentTaskTranscriptLogReader(dependencies.logsDir, undefined, secrets);
  }

  async page(request: AgentTaskTranscriptPageRequest): Promise<AgentTaskTranscriptPage> {
    const identity = this.resolveIdentity(request);
    const notices: AgentTaskTranscriptNotice[] = [];
    const lookup = await this.lookupTask(identity);
    const { job, task } = lookup;
    if (lookup.failed) this.addNotice(notices, { kind: 'partial-log', text: 'The job record could not be read; showing the retained conversation log.' });
    const threadId = task?.threadId || identity.threadId;
    const transcriptTask = job && task
      ? this.taskMetadata(job, task, identity.jobId, identity.taskIndex)
      : this.expiredTaskMetadata(threadId, identity.jobId, identity.taskIndex);

    const limit = this.normalizeLimit(request.limit, notices);
    const position = request.before ? this.decodeCursor(request.before, identity, notices) : { logOffset: null, record: null };

    const [traceHistory, conversation] = await Promise.all([
      job?.parentThreadId
        ? this.dependencies.traceHistory.get(job.parentThreadId, identity.jobId, identity.taskIndex).catch(() => null)
        : Promise.resolve(null),
      threadId ? this.dependencies.conversations.getByThread(threadId).catch(() => null) : Promise.resolve(null),
    ]);

    if (!job || !task) this.addNotice(notices, { kind: 'partial-log', text: 'Job record expired: check-ins and result are not available.' });
    if (job?.parentThreadId && !traceHistory) {
      this.addNotice(notices, { kind: 'partial-log', text: 'Some task check-ins or steering messages could not be read.' });
    }
    const records: AgentTaskTranscriptEntry[] = [];
    if (job && task) {
      records.push(...this.historyEntries(traceHistory, identity.jobId, identity.taskIndex));
      const result = this.resultEntry(task, job, identity.jobId, identity.taskIndex);
      if (result) records.push(result);
    }

    const logPath = conversation?.log_file;
    const opened = logPath && threadId ? await this.logReader.open(logPath, threadId, transcriptTask.live, position.logOffset) : null;
    if (!opened || opened.missing) {
      this.addNotice(notices, opened
        ? { kind: 'missing-log', text: 'The conversation log is missing or unavailable; showing the task history that was saved.' }
        : { kind: 'missing-log', text: 'The conversation log is not available; showing the task history that was saved.' });
    }
    opened?.notices.forEach(notice => this.addNotice(notices, notice));

    let merged: Awaited<ReturnType<AgentTaskTranscriptTimelineMerger['page']>>;
    try {
      merged = await new AgentTaskTranscriptTimelineMerger(limit).page(records, position, opened?.source ?? null);
    } finally {
      (await opened?.close() ?? []).forEach(notice => this.addNotice(notices, notice));
    }

    if (opened?.source?.truncated) {
      this.addNotice(notices, { kind: 'truncated', text: 'Some conversation log content exceeded the page byte or line-size limit and was omitted.' });
    }
    if (merged.entries.some(entry => entry.tool?.hasMore)) {
      this.addNotice(notices, { kind: 'truncated', text: 'Tool previews are shortened. Open a tool step to read its full redacted payload.' });
    }
    return this.scrubOutput({
      task: transcriptTask,
      entries: merged.entries,
      olderCursor: merged.older ? this.encodeCursor(identity, merged.older) : null,
      notices,
    });
  }

  async payload(request: AgentTaskTranscriptPayloadRequest): Promise<{ args: string; result: string }> {
    const identity = this.resolveIdentity(request);
    const { task } = await this.lookupTask(identity);
    const threadId = task?.threadId || identity.threadId;
    if (!threadId) return { args: '', result: '' };
    const conversation = await this.dependencies.conversations.getByThread(threadId).catch(() => null);
    const payload = conversation?.log_file
      ? await this.logReader.payload(conversation.log_file, request.entryId)
      : { args: '', result: '' };
    return this.scrubOutput(payload);
  }

  /** Never throws: a pruned job or a repository failure falls back to the threadId path. */
  private async lookupTask(identity: { jobId: string; taskIndex: number }): Promise<{ job?: AgentJob; task?: AgentJobTask; failed: boolean }> {
    if (!identity.jobId) return { failed: false };
    try {
      const job = await this.dependencies.jobs.job(identity.jobId);
      return { job, task: job?.tasks?.[identity.taskIndex], failed: false };
    } catch {
      return { failed: true };
    }
  }

  private resolveIdentity(request: AgentTaskTranscriptPageRequest | AgentTaskTranscriptPayloadRequest): { jobId: string; taskIndex: number; threadId: string } {
    const threadId = typeof request?.threadId === 'string' && request.threadId.trim() && request.threadId.length <= 512 ? request.threadId : '';
    if (request?.threadId !== undefined && !threadId) throw new Error('Invalid sub-agent task identity.');
    if (typeof request?.jobId === 'string' && request.jobId.trim() && Number.isSafeInteger(request.taskIndex) && (request.taskIndex as number) >= 0) {
      if (request.jobId.length > 512) throw new Error('Invalid sub-agent task identity.');
      return { jobId: request.jobId, taskIndex: request.taskIndex as number, threadId };
    }
    if (threadId && request.jobId === undefined && request.taskIndex === undefined) {
      return { jobId: '', taskIndex: -1, threadId };
    }
    throw new Error('Invalid sub-agent task identity.');
  }

  private expiredTaskMetadata(threadId: string, jobId: string, taskIndex: number): AgentTaskTranscriptTask {
    return {
      jobId, taskIndex, threadId: this.secrets.scrub(threadId), agentId: '', label: '',
      status: 'unknown', live: false, finishedAt: null, parentJobId: null, parentTaskIndex: null,
    };
  }

  private taskMetadata(job: AgentJob, task: AgentJobTask, jobId: string, taskIndex: number): AgentTaskTranscriptTask {
    const isOpenBlocker = task.status === 'blocked' && !task.returnedAt && !task.finishedAt;
    const live = ['running', 'parked'].includes(job.status) && (
      ['queued', 'running', 'parked'].includes(task.status) || isOpenBlocker
    );
    const finishedAt = task.finishedAt ?? (live ? undefined : job.finishedAt ?? undefined);
    return {
      jobId,
      taskIndex,
      threadId: this.secrets.scrub(typeof task.threadId === 'string' ? task.threadId : ''),
      agentId: this.secrets.scrub(task.agentId),
      label: this.secrets.scrub(task.label),
      status: task.status as AgentTaskTranscriptStatus,
      live,
      finishedAt: this.isoTimestamp(finishedAt),
      parentJobId: job.parentJobId ?? null,
      parentTaskIndex: job.parentTaskIndex ?? null,
    };
  }

  private normalizeLimit(requested: number | undefined, notices: AgentTaskTranscriptNotice[]): number {
    if (requested === undefined) return AgentTaskTranscriptReader.DEFAULT_LIMIT;
    if (!Number.isSafeInteger(requested) || requested < 1) {
      this.addNotice(notices, { kind: 'truncated', text: `Invalid page limit; using ${ AgentTaskTranscriptReader.DEFAULT_LIMIT } entries.` });
      return AgentTaskTranscriptReader.DEFAULT_LIMIT;
    }
    if (requested > AgentTaskTranscriptReader.MAX_LIMIT) {
      this.addNotice(notices, { kind: 'truncated', text: `Page limit capped at ${ AgentTaskTranscriptReader.MAX_LIMIT } entries; continue with older pages.` });
      return AgentTaskTranscriptReader.MAX_LIMIT;
    }
    return requested;
  }

  private historyEntries(history: AgentTraceHistoryData | null, jobId: string, taskIndex: number): AgentTaskTranscriptEntry[] {
    if (!history) return [];
    const ids = new AgentTaskTranscriptRecordIds();
    const entries: AgentTaskTranscriptEntry[] = [];
    for (const checkin of history.checkins ?? []) {
      const createdAt = Number(checkin.createdAt);
      const ts = this.isoTimestamp(createdAt) ?? new Date(0).toISOString();
      const text = [
        checkin.step,
        checkin.summary,
        checkin.filesTouched?.length ? `Files touched: ${ checkin.filesTouched.join(', ') }` : '',
        checkin.blockers?.length ? `Blockers: ${ checkin.blockers.join('; ') }` : '',
        typeof checkin.percent === 'number' ? `Progress: ${ checkin.percent }%` : '',
      ].filter(Boolean).join('\n');
      entries.push({ id: this.secrets.scrub(ids.next('checkin', jobId, taskIndex, createdAt, (checkin as unknown as { id?: unknown }).id, text)), ts, kind: 'checkin', text: this.secrets.scrub(text) });
    }
    for (const message of history.messages ?? []) {
      const createdAt = Number(message.createdAt);
      const ts = this.isoTimestamp(createdAt) ?? new Date(0).toISOString();
      entries.push({ id: this.secrets.scrub(ids.next('steer', jobId, taskIndex, createdAt, message.id, message.message)), ts, kind: 'steer', text: this.secrets.scrub(message.message) });
    }
    return entries;
  }

  private resultEntry(task: AgentJobTask, job: AgentJob, jobId: string, taskIndex: number): AgentTaskTranscriptEntry | null {
    const text = typeof task.completion?.output === 'string'
      ? task.completion.output
      : typeof task.summary === 'string' && task.summary
        ? task.summary
        : task.result === undefined ? '' : this.secrets.stringify(task.result, 2);
    if (!text) return null;
    const ts = this.isoTimestamp(task.returnedAt ?? task.finishedAt ?? job.finishedAt ?? job.createdAt) ?? new Date(0).toISOString();
    return { id: this.secrets.scrub(`result:${ jobId }:${ taskIndex }`), ts, kind: 'result', text: this.secrets.scrub(text) };
  }

  private encodeCursor(identity: { jobId: string; taskIndex: number; threadId: string }, position: AgentTaskTranscriptMergePosition): string {
    return Buffer.from(JSON.stringify({
      v: 3, h: this.cursorIdentity(identity), i: identity.taskIndex,
      o: position.logOffset, t: position.record?.timestamp ?? null,
      id: position.record ? this.secrets.scrub(position.record.id) : null,
    })).toString('base64url');
  }

  private decodeCursor(cursor: string, identity: { jobId: string; taskIndex: number; threadId: string }, notices: AgentTaskTranscriptNotice[]): AgentTaskTranscriptMergePosition {
    try {
      if (typeof cursor !== 'string' || cursor.length > 2048) throw new Error('cursor too long');
      const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      const isCurrentCursor = decoded?.v === 3 && decoded.h === this.cursorIdentity(identity) && decoded.i === identity.taskIndex;
      // Continue a page created before v3 without returning its embedded identities again.
      const isLegacyCursor = decoded?.v === 2 && decoded.j === identity.jobId && decoded.i === identity.taskIndex && (decoded.h ?? '') === identity.threadId;
      if (!isCurrentCursor && !isLegacyCursor) throw new Error('invalid cursor');
      const logOffset = decoded.o === null ? null : Number.isSafeInteger(decoded.o) && decoded.o >= 0 ? decoded.o : undefined;
      const hasRecord = decoded.t !== null || decoded.id !== null;
      if (logOffset === undefined || (hasRecord && (!Number.isFinite(decoded.t) || typeof decoded.id !== 'string'))) throw new Error('invalid cursor');
      return { logOffset, record: hasRecord ? { timestamp: decoded.t, id: this.secrets.scrub(decoded.id) } : null };
    } catch {
      this.addNotice(notices, { kind: 'truncated', text: 'The transcript page cursor was invalid; showing the newest page again.' });
      return { logOffset: null, record: null };
    }
  }

  private isoTimestamp(value: unknown): string | null {
    if (typeof value === 'string' && value) return value;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    try { return new Date(value).toISOString() } catch { return null }
  }

  private addNotice(notices: AgentTaskTranscriptNotice[], notice: AgentTaskTranscriptNotice): void {
    if (!notices.some(existing => existing.kind === notice.kind && existing.text === notice.text)) notices.push(notice);
  }

  /** Sanitize the complete IPC object, including metadata and future string fields. */
  private scrubOutput<T>(value: T): T {
    return this.secrets.redact(value) as T;
  }

  /** Bind cursors to an identity without serializing the raw job/thread ids into IPC output. */
  private cursorIdentity(identity: { jobId: string; taskIndex: number; threadId: string }): string {
    return createHash('sha256').update(JSON.stringify([identity.jobId, identity.taskIndex, identity.threadId])).digest('hex');
  }
}

/** Stable record ids: the row id when present, else time + content hash, with an ordinal only for exact duplicates. */
class AgentTaskTranscriptRecordIds {
  private readonly seen = new Map<string, number>();

  next(kind: 'checkin' | 'steer', jobId: string, taskIndex: number, createdAt: number, rowId: unknown, content: string): string {
    const time = String(Number.isFinite(createdAt) ? createdAt : 0).padStart(16, '0');
    const identity = (typeof rowId === 'string' && rowId) || typeof rowId === 'number'
      ? `row-${ createHash('sha256').update(String(rowId)).digest('hex').slice(0, 16) }`
      : createHash('sha256').update(content ?? '').digest('hex').slice(0, 16);
    const base = `${ kind }:${ jobId }:${ taskIndex }:${ time }:${ identity }`;
    const ordinal = this.seen.get(base) ?? 0;
    this.seen.set(base, ordinal + 1);
    return ordinal ? `${ base }:${ ordinal }` : base;
  }
}
