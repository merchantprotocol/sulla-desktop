// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTraceHistory, AgentTraceHistoryData } from '@pkg/agent/app/Services/AgentTraceHistory';
import type { AgentJob, AgentJobTask } from '@pkg/agent/tools/agents/jobRegistry';

import { AgentTaskTranscriptLogReader } from './AgentTaskTranscriptLogReader';
import { AgentTaskTranscriptPageWindow } from './AgentTaskTranscriptPageWindow';
import { LogSecretScrubber } from './LogSecretScrubber';
import type {
  AgentTaskTranscriptEntry,
  AgentTaskTranscriptNotice,
  AgentTaskTranscriptPage,
  AgentTaskTranscriptPageRequest,
  AgentTaskTranscriptSortKey,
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

  async page(request: AgentTaskTranscriptPageRequest): Promise<AgentTaskTranscriptPage>;
  async page(jobId: string, taskIndex: number, before?: string, requestedLimit?: number): Promise<AgentTaskTranscriptPage>;
  async page(jobIdOrRequest: string | AgentTaskTranscriptPageRequest, taskIndex?: number, before?: string, requestedLimit?: number): Promise<AgentTaskTranscriptPage> {
    const request = this.normalizePageRequest(jobIdOrRequest, taskIndex, before, requestedLimit);
    const identity = this.resolveIdentity(request);
    const job = identity.jobId ? await this.dependencies.jobs.job(identity.jobId) : undefined;
    const task = job?.tasks[identity.taskIndex];
    if (identity.jobId && (!job || !task)) throw new Error('Sub-agent task not found.');
    const threadId = task?.threadId || identity.threadId;
    const transcriptTask = job && task
      ? this.taskMetadata(job, task, identity.jobId, identity.taskIndex)
      : this.expiredTaskMetadata(threadId);

    const notices: AgentTaskTranscriptNotice[] = [];
    const limit = this.normalizeLimit(request.limit, notices);
    const beforeKey = request.before ? this.decodeCursor(request.before, identity.jobId, identity.taskIndex, notices, identity.threadId) : undefined;
    const window = new AgentTaskTranscriptPageWindow(limit, beforeKey);

    const [traceHistory, conversation] = await Promise.all([
      job?.parentThreadId
        ? this.dependencies.traceHistory.get(job.parentThreadId, identity.jobId, identity.taskIndex).catch(() => null)
        : Promise.resolve(null),
      threadId ? this.dependencies.conversations.getByThread(threadId).catch(() => null) : Promise.resolve(null),
    ]);

    if (!job) this.addNotice(notices, { kind: 'partial-log', text: 'Job record expired: check-ins and result are not available.' });
    if (job?.parentThreadId && !traceHistory) {
      this.addNotice(notices, { kind: 'partial-log', text: 'Some task check-ins or steering messages could not be read.' });
    }
    if (job) {
      this.addHistoryEntries(window, traceHistory, identity.jobId, identity.taskIndex);
      if (task) this.addResultEntry(window, task, job, identity.jobId, identity.taskIndex);
    }

    const logPath = conversation?.log_file;
    if (!logPath || !threadId) {
      this.addNotice(notices, { kind: 'missing-log', text: 'The conversation log is not available; showing the task history that was saved.' });
    } else {
      const log = await this.logReader.read(logPath, threadId, window, transcriptTask.live);
      log.notices.forEach(notice => this.addNotice(notices, notice));
      if (log.missing) this.addNotice(notices, { kind: 'missing-log', text: 'The conversation log is missing or unavailable; showing the task history that was saved.' });
    }

    const entries = window.visibleEntries;
    if (entries.some(entry => entry.tool?.hasMore)) {
      this.addNotice(notices, { kind: 'truncated', text: 'Tool previews are shortened. Open a tool step to read its full redacted payload.' });
    }
    const oldestVisibleKey = window.oldestVisibleKey;
    return {
      task: transcriptTask,
      entries,
      olderCursor: oldestVisibleKey ? this.encodeCursor(identity.jobId, identity.taskIndex, oldestVisibleKey, identity.threadId) : null,
      notices,
    };
  }

  async payload(request: AgentTaskTranscriptPayloadRequest): Promise<{ args: string; result: string }>;
  async payload(jobId: string, taskIndex: number, entryId: string): Promise<{ args: string; result: string }>;
  async payload(jobIdOrRequest: string | AgentTaskTranscriptPayloadRequest, taskIndex?: number, entryId?: string): Promise<{ args: string; result: string }> {
    const request: AgentTaskTranscriptPayloadRequest = typeof jobIdOrRequest === 'string'
      ? { jobId: jobIdOrRequest, taskIndex, entryId: entryId ?? '' }
      : jobIdOrRequest;
    const identity = this.resolveIdentity(request);
    const task = identity.jobId
      ? (await this.dependencies.jobs.job(identity.jobId).catch(() => undefined))?.tasks[identity.taskIndex]
      : undefined;
    const threadId = task?.threadId || identity.threadId;
    if (!threadId) return { args: '', result: '' };
    const conversation = await this.dependencies.conversations.getByThread(threadId).catch(() => null);
    return conversation?.log_file ? this.logReader.payload(conversation.log_file, request.entryId) : { args: '', result: '' };
  }

  private normalizePageRequest(jobIdOrRequest: string | AgentTaskTranscriptPageRequest, taskIndex?: number, before?: string, requestedLimit?: number): AgentTaskTranscriptPageRequest {
    return typeof jobIdOrRequest === 'string'
      ? { jobId: jobIdOrRequest, taskIndex, before, limit: requestedLimit }
      : jobIdOrRequest;
  }

  private resolveIdentity(request: AgentTaskTranscriptPageRequest | AgentTaskTranscriptPayloadRequest): { jobId: string; taskIndex: number; threadId: string } {
    if (typeof request?.jobId === 'string' && request.jobId.trim() && Number.isSafeInteger(request.taskIndex) && (request.taskIndex as number) >= 0) {
      if (request.jobId.length > 512) throw new Error('Invalid sub-agent task identity.');
      return { jobId: request.jobId, taskIndex: request.taskIndex as number, threadId: '' };
    }
    if (typeof request?.threadId === 'string' && request.threadId.trim() && request.threadId.length <= 512 && request.jobId === undefined && request.taskIndex === undefined) {
      return { jobId: '', taskIndex: -1, threadId: request.threadId };
    }
    throw new Error('Invalid sub-agent task identity.');
  }

  private expiredTaskMetadata(threadId: string): AgentTaskTranscriptTask {
    return {
      jobId: '', taskIndex: -1, threadId: this.secrets.scrub(threadId), agentId: '', label: '',
      status: 'unknown', live: false, finishedAt: null, parentJobId: null, parentTaskIndex: null,
    };
  }

  private validateTaskIdentity(jobId: string, taskIndex: number): void {
    if (typeof jobId !== 'string' || !jobId.trim() || jobId.length > 512 || !Number.isSafeInteger(taskIndex) || taskIndex < 0) {
      throw new Error('Invalid sub-agent task identity.');
    }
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
      threadId: typeof task.threadId === 'string' ? task.threadId : '',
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

  private addHistoryEntries(window: AgentTaskTranscriptPageWindow, history: AgentTraceHistoryData | null,
    jobId: string, taskIndex: number): void {
    if (!history) return;
    history.checkins.forEach((checkin, index) => {
      const createdAt = Number(checkin.createdAt);
      const ts = this.isoTimestamp(createdAt) ?? new Date(0).toISOString();
      const text = [
        checkin.step,
        checkin.summary,
        checkin.filesTouched?.length ? `Files touched: ${ checkin.filesTouched.join(', ') }` : '',
        checkin.blockers?.length ? `Blockers: ${ checkin.blockers.join('; ') }` : '',
        typeof checkin.percent === 'number' ? `Progress: ${ checkin.percent }%` : '',
      ].filter(Boolean).join('\n');
      window.add({ id: `checkin:${ jobId }:${ taskIndex }:${ String(createdAt).padStart(16, '0') }:${ String(index).padStart(12, '0') }`, ts, kind: 'checkin', text: this.secrets.scrub(text) });
    });
    history.messages.forEach((message, index) => {
      const createdAt = Number(message.createdAt);
      const ts = this.isoTimestamp(createdAt) ?? new Date(0).toISOString();
      const id = `steer:${ jobId }:${ taskIndex }:${ String(createdAt).padStart(16, '0') }:${ String(index).padStart(12, '0') }`;
      window.add({ id, ts, kind: 'steer', text: this.secrets.scrub(message.message) });
    });
  }

  private addResultEntry(window: AgentTaskTranscriptPageWindow, task: AgentJobTask, job: AgentJob, jobId: string, taskIndex: number): void {
    const text = typeof task.completion?.output === 'string'
      ? task.completion.output
      : typeof task.summary === 'string' && task.summary
        ? task.summary
        : task.result === undefined ? '' : this.stringifyValue(task.result);
    if (!text) return;
    const ts = this.isoTimestamp(task.returnedAt ?? task.finishedAt ?? job.finishedAt ?? job.createdAt) ?? new Date(0).toISOString();
    window.add({ id: `result:${ jobId }:${ taskIndex }`, ts, kind: 'result', text: this.secrets.scrub(text) });
  }

  private encodeCursor(jobId: string, taskIndex: number, key: AgentTaskTranscriptSortKey, threadId: string): string {
    return Buffer.from(JSON.stringify({ v: 1, j: jobId, i: taskIndex, h: threadId, t: key.timestamp, id: key.id })).toString('base64url');
  }

  private decodeCursor(cursor: string, jobId: string, taskIndex: number, notices: AgentTaskTranscriptNotice[], threadId: string): AgentTaskTranscriptSortKey | undefined {
    try {
      if (cursor.length > 2048) throw new Error('cursor too long');
      const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (decoded?.v !== 1 || decoded.j !== jobId || decoded.i !== taskIndex || (decoded.h ?? '') !== threadId || !Number.isFinite(decoded.t) || typeof decoded.id !== 'string') throw new Error('invalid cursor');
      return { timestamp: decoded.t, id: decoded.id };
    } catch {
      this.addNotice(notices, { kind: 'truncated', text: 'The transcript page cursor was invalid; showing the newest page again.' });
      return undefined;
    }
  }

  private isoTimestamp(value: unknown): string | null {
    if (typeof value === 'string' && value) return value;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    try { return new Date(value).toISOString() } catch { return null }
  }

  private stringifyValue(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value, null, 2) ?? '' } catch { return String(value) }
  }

  private addNotice(notices: AgentTaskTranscriptNotice[], notice: AgentTaskTranscriptNotice): void {
    if (!notices.some(existing => existing.kind === notice.kind && existing.text === notice.text)) notices.push(notice);
  }
}
