// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';

type SupersededBy = { decisionId: string; versionId: string; versionLabel: string };
type OvertakenState = { versionId: string | null };
type OutcomeReport = { state: 'published' } | { state: 'failed'; error: string; retryable: boolean };

/** The DecisionService surface the applier needs; every write goes through it. */
export interface PublishDecisionSource {
  subscribe(listener: (record: DecisionRecord) => void): () => void;
  find(id: string): Promise<DecisionRecord | undefined>;
  publishApprovalsToApply(limit?: number): Promise<DecisionRecord[]>;
  newerPublishApproval(record: DecisionRecord): Promise<DecisionRecord | undefined>;
  supersedeStalePublishApproval(id: string, supersededBy: SupersededBy): Promise<boolean>;
  recordPublishOutcome(id: string, report: OutcomeReport): Promise<boolean>;
  markPublishRejectedInFiles(id: string): Promise<boolean>;
}

type FilesResponse = { ok: boolean; status: number; json?: () => Promise<unknown> };

export interface FilesPublishClient {
  request(path: string, options: { method: string; headers?: Record<string, string>; body?: string }): Promise<FilesResponse>;
}

/** Main-process projection hook. The implementation verifies exact published-root provenance before writing Postgres. */
export interface PublishedAgentProjection {
  projectApprovedAgent(fileId: string, versionId: string): Promise<void>;
}

/** How often and how long an uncertain Files result is retried in this process before it is saved as failed. */
export class FilesPublishRetryPolicy {
  constructor(
    readonly delaysMs: readonly number[] = [2_000, 10_000, 30_000],
    private readonly sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => { setTimeout(resolve, ms).unref?.() }),
  ) {}

  wait(attempt: number): Promise<void> { return this.sleep(this.delaysMs[attempt] ?? 0) }
}

/** What the file looks like in Files right now, for deciding whether an approved draft may still publish. */
type DraftState =
  | { kind: 'present'; publishedVersionId: string | null }
  | { kind: 'gone'; message: string }
  | { kind: 'uncertain'; message: string };

/** One attempt's verdict: finished, or worth retrying because Files did not give a definitive answer. */
type AttemptResult = { done: true } | { done: false; message: string };

const DRAFT_GONE = 'The requested draft was deleted or moved before approval; nothing was published.';
const DRAFT_TRASHED = 'The requested draft was moved to the trash before approval; nothing was published.';
const DRAFT_MOVED = 'The requested draft was moved after this approval was created; nothing was published.';
const DRAFT_UNVERIFIABLE = 'Files could not verify the requested draft; nothing was published.';
const UNREACHABLE = 'Files was unreachable while publishing this draft; publication was not confirmed.';

/**
 * Applies durable human publish decisions to Files exactly once. Uncertain Files results are
 * retried with backoff and never turn into a rejection; an approval a newer draft overtook is
 * superseded, never published over the newer version.
 */
export class FilesPublishDecisionApplier {
  private static readonly REPLAY_LIMIT = 100;
  private static readonly REPLAY_CONCURRENCY = 3;
  private readonly handled = new Set<string>();
  private readonly inFlight = new Set<string>();
  private unsubscribe?: () => void;
  private disposed = false;

  constructor(
    private readonly decisions: PublishDecisionSource,
    private readonly client: () => Promise<FilesPublishClient>,
    private readonly reportFailure: (message: string, error?: unknown) => void,
    private readonly retry: FilesPublishRetryPolicy = new FilesPublishRetryPolicy(),
    private readonly batches?: { apply(id: string): Promise<void> },
    private readonly publishedAgents?: PublishedAgentProjection,
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.disposed = false;
    this.unsubscribe = this.decisions.subscribe(record => { void this.apply(record) });
    void this.replayPending().catch(error => this.reportFailure('Could not replay pending Files publish approvals.', error));
  }

  /** After a restart, finish only the Files actions still owed by publish-approval records, a few at a time. */
  async replayPending(): Promise<void> {
    const queue = [...await this.decisions.publishApprovalsToApply(FilesPublishDecisionApplier.REPLAY_LIMIT)];
    const worker = async() => {
      for (let next = queue.shift(); next && !this.disposed; next = queue.shift()) await this.apply(next);
    };
    await Promise.all(Array.from({ length: Math.min(FilesPublishDecisionApplier.REPLAY_CONCURRENCY, queue.length) }, worker));
  }

  private async apply(announced: DecisionRecord): Promise<void> {
    if (announced.payload?.publishBatch) {
      if (announced.status === 'approved') {
        await this.batches?.apply(announced.id).catch(error => this.reportFailure('Could not settle a Teams publish batch.', error));
      }
      return;
    }
    if (!this.owesFilesAction(announced) || this.handled.has(announced.id) || this.inFlight.has(announced.id)) return;
    this.inFlight.add(announced.id);
    try {
      let lastMessage = '';
      for (let attempt = 0; !this.disposed; attempt++) {
        const result = await this.attempt(announced);
        if (result.done) return;
        lastMessage = result.message;
        if (attempt >= this.retry.delaysMs.length) break;
        await this.retry.wait(attempt);
      }
      if (this.disposed) return;
      const current = await this.decisions.find(announced.id);
      if (current?.status === 'approved') {
        // Still pending in Files: the next start retries it, unless a newer draft overtakes it first.
        this.reportFailure(lastMessage || UNREACHABLE);
        await this.saveOutcome(announced.id, { state: 'failed', error: lastMessage || UNREACHABLE, retryable: true });
      } else {
        this.reportFailure(`Files publish request reject failed: ${ lastMessage }`);
      }
    } finally {
      this.inFlight.delete(announced.id);
    }
  }

  /** Re-reads the record each time: a retry must act on what is stored now, not on an old event. */
  private async attempt(announced: DecisionRecord): Promise<AttemptResult> {
    // Rejecting is always safe; publishing needs the stored, human-approved record.
    const record = await this.decisions.find(announced.id) ?? (announced.status === 'approved' ? undefined : announced);
    if (!record || !this.owesFilesAction(record)) return { done: true };
    try {
      const client = await this.client();
      return record.status === 'approved' ? await this.approve(client, record) : await this.reject(client, record);
    } catch {
      return { done: false, message: record.status === 'approved' ? UNREACHABLE : 'Files was unreachable.' };
    }
  }

  private async approve(client: FilesPublishClient, record: DecisionRecord): Promise<AttemptResult> {
    const newer = await this.decisions.newerPublishApproval(record);
    if (newer) return this.supersede(client, record, {
      decisionId: newer.id,
      versionId: this.text(newer.payload?.versionId),
      versionLabel: this.text(newer.payload?.draftVersionLabel) || 'draft',
    });
    const draft = await this.draftState(client, record);
    if (draft.kind === 'uncertain') return { done: false, message: draft.message };
    if (draft.kind === 'gone') {
      await this.rejectQuietly(client, record);
      this.reportFailure(draft.message);
      await this.saveOutcome(record.id, { state: 'failed', error: draft.message, retryable: false });
      return { done: true };
    }
    const overtaken = this.overtakenBy(record, draft.publishedVersionId);
    // No newer decision here (Files changed its published state elsewhere): an empty decisionId says so.
    if (overtaken) return this.supersede(client, record, {
      decisionId: '', versionId: overtaken.versionId ?? '', versionLabel: 'draft',
    });
    const response = await this.post(client, record, 'approve');
    if (response.ok || await this.alreadyPublished(response)) {
      // Keep the approval replayable until the exact published root is durable in Postgres; a fresh
      // spawn reads that database row, not a Files side cache.
      try {
        const fileId = this.text(record.payload?.fileId);
        const versionId = this.text(record.payload?.versionId);
        if (fileId && versionId) await this.publishedAgents?.projectApprovedAgent(fileId, versionId);
      } catch (error) {
        return { done:false, message:`Files published, but the agent definition projection is not yet durable: ${ error instanceof Error ? error.message : String(error) }` };
      }
      if (await this.saveOutcome(record.id, { state: 'published' })) this.handled.add(record.id);
      return { done: true };
    }
    if (this.isUncertain(response.status)) {
      return { done: false, message: `Files could not confirm publishing this draft (HTTP ${ response.status }); it was not marked published.` };
    }
    const message = response.status === 404
      ? DRAFT_GONE
      : `Files refused publishing this draft (HTTP ${ response.status }); it was not marked published.`;
    this.reportFailure(message);
    await this.saveOutcome(record.id, { state: 'failed', error: message, retryable: false });
    return { done: true };
  }

  private async reject(client: FilesPublishClient, record: DecisionRecord): Promise<AttemptResult> {
    const response = await this.post(client, record, 'reject');
    if (response.ok || response.status === 409 || response.status === 404) {
      this.handled.add(record.id);
      await this.decisions.markPublishRejectedInFiles(record.id).catch(error => this.reportFailure('Could not record the Files rejection.', error));
      return { done: true };
    }
    if (this.isUncertain(response.status)) return { done: false, message: `HTTP ${ response.status }` };
    this.reportFailure(`Files publish request reject failed: HTTP ${ response.status }`);
    return { done: true };
  }

  /**
   * The approval is stale: DecisionService retires it, then its Files request is rejected here
   * (this record is in flight, so its own denial event is not applied separately).
   */
  private async supersede(client: FilesPublishClient, record: DecisionRecord, by: SupersededBy): Promise<AttemptResult> {
    if (!await this.decisions.supersedeStalePublishApproval(record.id, by)) {
      this.reportFailure('A stale publish approval could not be marked superseded; it was not published.');
      return { done: true };
    }
    const superseded = await this.decisions.find(record.id);
    return superseded && superseded.status !== 'approved' ? this.reject(client, superseded) : { done: true };
  }

  /** Files changed the published state after this request was made: applying now could overwrite newer work. */
  private overtakenBy(record: DecisionRecord, current: string | null): OvertakenState | null {
    const payload = record.payload ?? {};
    if (!('publishedVersionId' in payload)) return null;
    const baseline = typeof payload.publishedVersionId === 'string' ? payload.publishedVersionId : null;
    // A non-null baseline becoming null is also a change: the approved version no longer has its original base.
    if (baseline !== null && current === null) return { versionId: null };
    return current !== baseline && current !== payload.versionId ? { versionId: current } : null;
  }

  /** Records announced by DecisionService that still owe Files an approve or a reject. */
  private owesFilesAction(record: DecisionRecord): boolean {
    const payload = record.payload ?? {};
    if (typeof payload.filesPublishRequestId !== 'string' || !payload.filesPublishRequestId || record.kind !== 'approval') return false;
    if (record.status === 'denied' || record.status === 'expired') return payload.filesRejectedAt === undefined;
    if (record.status !== 'approved' || record.answeredBy?.kind !== 'human') return false;
    const outcome = payload.publishOutcome;
    const outcomeState = outcome && typeof outcome === 'object' ? (outcome as Record<string, unknown>).state : undefined;
    if (outcomeState === 'published' || payload.publishApprovalStatus === 'published') {
      this.handled.add(record.id);
      return false;
    }
    // Only records written by the publish-approval flow are applied; older history has no status.
    // A definitive failure (moved, refused) is final; only an uncertain one is retried.
    if (payload.publishApprovalStatus === 'pending') return true;
    return payload.publishApprovalStatus === 'failed' && outcome !== null && typeof outcome === 'object'
      && (outcome as Record<string, unknown>).retryable === true;
  }

  private async draftState(client: FilesPublishClient, record: DecisionRecord): Promise<DraftState> {
    const fileId = record.payload?.fileId;
    if (typeof fileId !== 'string' || !fileId) return { kind: 'uncertain', message: DRAFT_UNVERIFIABLE };
    let response: FilesResponse;
    try {
      response = await client.request(`/v1/files/${ encodeURIComponent(fileId) }`, { method: 'GET', headers: { accept: 'application/json' } });
    } catch {
      return { kind: 'uncertain', message: UNREACHABLE };
    }
    if (response.status === 404) return { kind: 'gone', message: DRAFT_GONE };
    if (!response.ok) {
      return { kind: 'uncertain', message: `Files could not verify the draft (HTTP ${ response.status }); nothing was published yet.` };
    }
    let details: unknown;
    try {
      details = response.json ? await response.json() : undefined;
    } catch {
      return { kind: 'uncertain', message: 'Files returned an unreadable draft description; nothing was published yet.' };
    }
    if (!details || typeof details !== 'object') return { kind: 'uncertain', message: DRAFT_UNVERIFIABLE };
    const file = details as Record<string, unknown>;
    // Files still describes trashed files (200 with deleted_at): a trashed draft is gone.
    if (file.deleted_at !== undefined && file.deleted_at !== null) return { kind: 'gone', message: DRAFT_TRASHED };
    const requestedPath = record.payload?.path;
    if (typeof requestedPath === 'string' && requestedPath && typeof file.path === 'string'
        && this.normalizePath(file.path) !== this.normalizePath(requestedPath)) {
      return { kind: 'gone', message: DRAFT_MOVED };
    }
    const published = file.published_version_id;
    if (typeof published === 'string' || published === null) return { kind: 'present', publishedVersionId: published };
    return { kind: 'uncertain', message: DRAFT_UNVERIFIABLE };
  }

  private async post(client: FilesPublishClient, record: DecisionRecord, action: 'approve' | 'reject'): Promise<FilesResponse> {
    return client.request(`/v1/files/publish-requests/${ encodeURIComponent(String(record.payload?.filesPublishRequestId)) }/${ action }`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
  }

  private async rejectQuietly(client: FilesPublishClient, record: DecisionRecord): Promise<void> {
    await this.post(client, record, 'reject').catch(() => undefined);
  }

  /** Files gave no definitive answer: a server error, overload or a retryable database outage. */
  private isUncertain(status: number): boolean {
    return status >= 500 || status === 408 || status === 429;
  }

  private async alreadyPublished(response: FilesResponse): Promise<boolean> {
    if (response.status !== 409 || !response.json) return false;
    try {
      const body = await response.json();
      const message = typeof body === 'string' ? body : body && typeof body === 'object'
        ? [ (body as Record<string, unknown>).error, (body as Record<string, unknown>).message ]
          .filter((value): value is string => typeof value === 'string')
          .join(' ')
        : '';
      return /already\s+published|publish request is approved/i.test(message);
    } catch {
      return false;
    }
  }

  private normalizePath(path: string): string {
    return path.replace(/^\/?mnt\/sulla-files\//, '').replace(/^\/+/, '');
  }

  private text(value: unknown): string {
    return typeof value === 'string' ? value : '';
  }

  private async saveOutcome(id: string, report: OutcomeReport): Promise<boolean> {
    try {
      const saved = await this.decisions.recordPublishOutcome(id, report);
      if (!saved) this.reportFailure('The Files result could not be saved to its approval record; the card remains unconfirmed.');
      return saved;
    } catch (failure) {
      this.reportFailure('The Files result could not be saved to its approval record; the card remains unconfirmed.', failure);
      return false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.handled.clear();
    this.inFlight.clear();
  }
}
