// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { PublishBatch, PublishBatchItem, PublishBatchResult, PublishBatchSelection } from '@pkg/shared/publishBatch';
import { UseCasePackageIdentity } from './UseCasePackageActivationRetrier';

interface BatchDecisions {
  find(id: string): Promise<DecisionRecord | undefined>;
  expirePublishBatch(id: string, now: number): Promise<void>;
  requestPublishBatch(id: string, batch: PublishBatch): Promise<DecisionRecord>;
  recordPublishBatchItem(id: string, fileId: string, result: PublishBatchResult): Promise<void>;
}

interface BatchFiles {
  currentAuthorityId(): Promise<string>;
  request(path: string, init?: RequestInit, options?: { authority: { kind: 'agent'; agentId: string } }): Promise<{
    ok: boolean; status: number; headers: Pick<Headers,'get'>; json(): Promise<unknown>;
  }>;
}

type FileDetails = { path?: string; deleted_at?: unknown; draft_version_id?: string; published_version_id?: string | null; access?: { role?: string } };

class PublishBatchFailure extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message) }
}

/** The private Desktop entry point to the same Files request/approval lifecycle as files/request_publish. */
export class FilesPublishBatch {
  private static readonly MANIFEST = /^Use Cases\/agents\/[a-zA-Z0-9][a-zA-Z0-9_-]*\/agent\.(json|yaml|yml)$/;
  private static readonly ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  private readonly running = new Map<string, { promise: Promise<void>; retry: boolean }>();

  constructor(
    private readonly decisions: BatchDecisions,
    private readonly files: BatchFiles,
    private readonly activatePackage: (identity: UseCasePackageIdentity) => Promise<void> = async() => undefined,
  ) {}

  async request(selection: unknown): Promise<{ decisionId: string; status: DecisionRecord['status'] }> {
    const items = this.selection(selection);
    const authorityId = await this.authority();
    let id = 'teams-publish:' + this.hash(JSON.stringify([authorityId, items]));
    for (;;) {
      let record = await this.decisions.find(id);
      if (!record) {
        const batch = await this.review(items, authorityId);
        await this.requireAuthority(authorityId);
        record = await this.decisions.requestPublishBatch(id, batch);
      }
      if (record.payload?.publishBatch?.authorityId !== authorityId) {
        throw new Error('Could not reuse the Teams publish approval.');
      }
      const now = Date.now();
      if ((record.status === 'pending' || record.status === 'deferred') && record.expiresAt <= now) {
        await this.decisions.expirePublishBatch(id, now);
        // Reread: an approval may have won the settlement race before expiry.
        continue;
      }
      if (record.status !== 'denied' && record.status !== 'expired') {
        await this.requireAuthority(authorityId);
        return { decisionId: record.id, status: record.status };
      }
      // Keep old cards immutable. Every caller derives the same successor, including after restart.
      id = 'teams-publish:' + this.hash(id);
    }
  }

  private async review(items: PublishBatchSelection[], authorityId: string): Promise<PublishBatch> {
    const reviewed: PublishBatchItem[] = [];
    for (const item of items) {
      const file = await this.details(item.fileId);
      if (!file.path || !FilesPublishBatch.MANIFEST.test(file.path) || file.deleted_at) throw new Error('Only live Teams agent manifests can be reviewed.');
      if (file.draft_version_id !== item.versionId || !(typeof file.published_version_id === 'string' || file.published_version_id === null)) {
        throw new Error('A Teams draft changed. Refresh the drafts before requesting approval.');
      }
      reviewed.push({ ...item, path: file.path, publishedVersionId: file.published_version_id });
    }
    return { authorityId, items: reviewed, results: {} };
  }

  async authorize(id: string): Promise<void> {
    const record = await this.decisions.find(id);
    if (record?.payload?.publishBatch) await this.requireAuthority(record.payload.publishBatch.authorityId);
  }

  /** Startup/replay processes unfinished items; explicit retry processes transient failures as well. */
  apply(id: string, retry = false): Promise<void> {
    const prior = this.running.get(id);
    if (prior && (!retry || prior.retry)) return prior.promise;
    const run = () => this.applyStored(id, retry);
    // An explicit Retry must read the results written by replay, even when replay rejected.
    const promise = (prior ? prior.promise.then(run, run) : run()).finally(() => {
      if (this.running.get(id)?.promise === promise) this.running.delete(id);
    });
    this.running.set(id, { promise, retry });
    return promise;
  }

  private async applyStored(id: string, retry: boolean): Promise<void> {
    const record = await this.decisions.find(id);
    const batch = record?.payload?.publishBatch;
    if (!batch || record?.status !== 'approved') {
      if (retry) throw new Error('Only an approved Teams publish can be retried.');
      return;
    }
    if (retry) await this.requireAuthority(batch.authorityId);
    for (const item of batch.items) {
      const previous = batch.results[item.fileId];
      if (previous && (!retry || previous.state !== 'failed' || !previous.retryable)) {
        if (previous.state === 'published') await this.activatePublishedPackage(item);
        continue;
      }
      let result: PublishBatchResult;
      try {
        await this.requireAuthority(batch.authorityId);
        await this.publish(item, batch.authorityId);
        result = { state: 'published' };
      } catch (error) {
        result = error instanceof PublishBatchFailure
          ? { state: 'failed', error: error.message, retryable: error.retryable }
          : { state: 'failed', error: 'Files could not confirm publication. Retry to check this version again.', retryable: true };
      }
      await this.decisions.recordPublishBatchItem(id, item.fileId, result);
      if (result.state === 'published') await this.activatePublishedPackage(item);
    }
  }

  private async activatePublishedPackage(item: PublishBatchItem): Promise<void> {
    const identity = UseCasePackageIdentity.fromPath(item.path);
    if (identity) await this.activatePackage(identity);
  }

  private async publish(item: PublishBatchItem, authorityId: string): Promise<void> {
    const file = await this.details(item.fileId);
    // A committed Files approval can be replayed here; applyStored still activates the package afterward.
    if (await this.wasApproved(item)) return;
    if (file.deleted_at || file.path !== item.path || file.draft_version_id !== item.versionId || file.published_version_id !== item.publishedVersionId) {
      throw new PublishBatchFailure('The reviewed draft or its published base changed. Request approval for the current draft.', false);
    }
    await this.requireAuthority(authorityId);
    const endpoint = `/v1/files/${ item.fileId }/versions/${ item.versionId }/publish-request`;
    const created = await this.files.request(endpoint, {
      method: 'POST', headers: { 'x-sulla-publish-review': 'locked-v1' },
    }, { authority: { kind: 'agent', agentId: 'sulla-desktop-teams' } });
    if (!created.ok) throw this.failure(created.status);
    if (created.headers.get('x-sulla-publish-review') !== 'locked-v1') {
      throw new PublishBatchFailure('Files needs the Teams publication update before this draft can be published. Retry after updating.', true);
    }
    const request = await created.json() as { id?: string };
    if (typeof request?.id !== 'string' || !FilesPublishBatch.ID.test(request.id)) throw new Error('Missing Files receipt.');
    await this.requireAuthority(authorityId);
    const applied = await this.files.request(`/v1/files/publish-requests/${ request.id }/approve`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedReview: item }),
    });
    if (applied.ok) return;
    if (applied.status === 409) {
      if (await this.wasApproved(item)) return;
      throw new PublishBatchFailure('The reviewed Files request is no longer current. Request approval for the current draft.', false);
    }
    throw this.failure(applied.status);
  }

  private async wasApproved(item: PublishBatchItem): Promise<boolean> {
    const response = await this.files.request(`/v1/files/publish-requests?status=approved&fileId=${ item.fileId }`);
    if (!response.ok) throw this.failure(response.status);
    const body = await response.json() as { requests?: Array<{ file_id: string; version_id: string; path: string; status: string }> };
    if (!Array.isArray(body?.requests)) throw new Error('Missing Files approvals.');
    return body.requests.some(row => row.file_id === item.fileId && row.version_id === item.versionId && row.path === item.path && row.status === 'approved');
  }

  private async details(fileId: string): Promise<FileDetails> {
    const response = await this.files.request(`/v1/files/${ fileId }`);
    if (!response.ok) throw this.failure(response.status);
    const file = await response.json() as FileDetails;
    if (file?.access?.role !== 'manage') throw new PublishBatchFailure('You no longer have permission to publish this file.', false);
    return file;
  }

  private failure(status: number): PublishBatchFailure {
    return new PublishBatchFailure(`Files did not confirm publication (HTTP ${ status }).`, status >= 500 || [408, 423, 429].includes(status));
  }

  private hash(value: string): string { return createHash('sha256').update(value).digest('hex') }
  private async authority(): Promise<string> {
    const id = await this.files.currentAuthorityId();
    if (!id) throw new PublishBatchFailure('Sign in to Files before publishing Teams drafts.', true);
    return this.hash(id);
  }

  private async requireAuthority(expected: string): Promise<void> {
    if (await this.authority() !== expected) throw new PublishBatchFailure('Switch to the Files account that requested publication, then retry.', true);
  }

  private selection(value: unknown): PublishBatchSelection[] {
    if (!Array.isArray(value) || !value.length || value.length > 100) throw new Error('Select 1 to 100 changed Teams agent drafts.');
    const unique = new Map<string, string>();
    for (const item of value) {
      if (typeof item?.fileId !== 'string' || typeof item?.versionId !== 'string'
          || !FilesPublishBatch.ID.test(item.fileId) || !FilesPublishBatch.ID.test(item.versionId)) throw new Error('A file and exact draft version are required.');
      const fileId = item.fileId.toLowerCase(), versionId = item.versionId.toLowerCase();
      if (unique.has(fileId) && unique.get(fileId) !== versionId) throw new Error('Select only one draft version per file.');
      unique.set(fileId, versionId);
    }
    return [...unique].sort(([a], [b]) => a.localeCompare(b)).map(([fileId, versionId]) => ({ fileId, versionId }));
  }
}
