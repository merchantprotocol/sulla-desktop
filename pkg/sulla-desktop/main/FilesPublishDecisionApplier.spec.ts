// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';
import type { DecisionRecord } from '@pkg/shared/decisions';
import { DecisionService } from '@pkg/agent/services/DecisionService';
import { DecisionExpirySweeper } from '@pkg/agent/services/DecisionExpirySweeper';
import { PublishApprovalCoordinator } from '@pkg/agent/tools/files/PublishApprovalCoordinator';
import { PublishApprovalOutcomeMessage } from '@pkg/agent/tools/files/PublishApprovalOutcomeMessage';
import { PublishApprovalViewBuilder } from '@pkg/shared/publishApproval';
import { FilesPublishDecisionApplier, FilesPublishRetryPolicy } from './FilesPublishDecisionApplier';

type FilesResponse = { ok: boolean; status: number; headers?: Pick<Headers, 'get'>; json?: () => Promise<unknown> };

const HISTORICAL_RECEIPT_PATH = '/v1/system/coding-manager-prompt/publication/receipt';

/** In-memory human_decisions with the guarded writes HumanDecisionRepository/PendingDecisionRepository perform. */
class DecisionTable {
  readonly records = new Map<string, DecisionRecord>();
  successfulDurableSettles = 0;
  private outcomeOf(record?: DecisionRecord): unknown {
    const outcome = record?.payload?.publishOutcome;
    return outcome && typeof outcome === 'object' ? (outcome as Record<string, unknown>).state : undefined;
  }

  readonly repository = {
    insert: vi.fn(async(record: DecisionRecord) => { this.records.set(record.id, structuredClone(record)) }),
    settle: vi.fn(async(id: string, _action: string, next: DecisionRecord) => {
      const previous = this.records.get(id);
      if (!previous || previous.status !== 'pending') return false;
      this.records.set(id, next);
      return true;
    }),
    settleDurablePublish: vi.fn(async(id: string, _action: string, next: DecisionRecord, now: number) => {
      const previous = this.records.get(id);
      if (!previous || !['pending', 'deferred'].includes(previous.status) || now >= previous.expiresAt) return false;
      this.records.set(id, structuredClone(next));
      this.successfulDurableSettles += 1;
      return true;
    }),
    updatePublishOutcome: vi.fn(async(id: string, write: any) => {
      const previous = this.records.get(id);
      if (!previous || previous.status !== 'approved' || (this.outcomeOf(previous) ?? 'failed') !== 'failed'
          || !['pending', 'failed'].includes(String(previous.payload?.publishApprovalStatus ?? 'pending'))) return undefined;
      const payload: Record<string, unknown> = { ...previous.payload, publishApprovalStatus: write.state, publishOutcome: write.publishOutcome };
      if (write.state === 'failed') payload.error = write.error; else delete payload.error;
      const next = { ...previous, payload, error: write.state === 'failed' ? write.error : null } as DecisionRecord;
      this.records.set(id, next);
      return structuredClone(next);
    }),
    supersedeApprovedPublish: vi.fn(async(id: string, supersededBy: any, now: number) => {
      const previous = this.records.get(id);
      if (!previous || previous.status !== 'approved' || (this.outcomeOf(previous) ?? 'failed') !== 'failed'
          || !['pending', 'failed'].includes(String(previous.payload?.publishApprovalStatus))) return undefined;
      const { error: _error, ...payload } = previous.payload ?? {};
      const next = { ...previous, status: 'denied', error: null, payload: { ...payload, publishApprovalStatus: 'superseded', supersededBy, supersededAt: now } } as DecisionRecord;
      this.records.set(id, next);
      return structuredClone(next);
    }),
    markPublishOutcomeDelivered: vi.fn(async(id: string, state: string, at: number) => {
      const previous = this.records.get(id);
      if (!previous) return false;
      this.records.set(id, { ...previous, payload: { ...previous.payload, outcomeDelivered: { state, at } } });
      return true;
    }),
    markPublishRejectedInFiles: vi.fn(async(id: string, at: number) => {
      const previous = this.records.get(id);
      if (!previous || !['denied', 'expired'].includes(previous.status)) return false;
      this.records.set(id, { ...previous, payload: { ...previous.payload, filesRejectedAt: at } });
      return true;
    }),
    expirePending: vi.fn(async(id: string) => {
      const previous = this.records.get(id);
      if (!previous || !['pending', 'deferred'].includes(previous.status)) return undefined;
      const expired = { ...previous, status: 'expired' } as DecisionRecord;
      this.records.set(id, expired);
      return expired;
    }),
    listRecent: vi.fn(async() => [...this.records.values()]),
  };

  readonly pending = {
    ancestry: vi.fn(async() => []),
    findById: vi.fn(async(id: string) => { const row = this.records.get(id); return row && structuredClone(row) }),
    openPublishApprovalsForFile: vi.fn(async(fileId: string) => [...this.records.values()]
      .filter(record => (['pending', 'deferred'].includes(record.status) || record.status === 'approved' && record.payload?.publishApprovalStatus === 'failed')
        && record.payload?.fileId === fileId)
      .sort((a, b) => a.createdAt - b.createdAt)),
    publishApprovalsToApply: vi.fn(async(limit: number) => [...this.records.values()].filter(record => {
      const payload = record.payload ?? {};
      if (!payload.filesPublishRequestId || payload.publishApprovalStatus === undefined) return false;
      if (record.status === 'approved') {
        return payload.publishApprovalStatus === 'pending'
          || payload.publishApprovalStatus === 'failed' && (payload.publishOutcome as any)?.retryable === true;
      }
      return ['denied', 'expired'].includes(record.status) && payload.filesRejectedAt === undefined;
    }).sort((a, b) => a.createdAt - b.createdAt).slice(0, limit)),
    newerPublishApprovalForFile: vi.fn(async(fileId: string, createdAt: number, excludeId: string) => [...this.records.values()]
      .filter(record => record.payload?.fileId === fileId && record.id !== excludeId && record.createdAt > createdAt)
      .sort((a, b) => b.createdAt - a.createdAt)[0]),
    expireOpenDecisions: vi.fn(async() => [] as DecisionRecord[]),
  };
}

/** The Files HTTP API: a file description per id and scripted answers for publish actions. */
class FakeFiles {
  readonly calls: { path: string; method: string }[] = [];
  readonly details = new Map<string, Record<string, unknown>>();
  detailFailure?: FilesResponse;
  readonly actionResults: (FilesResponse | Error)[] = [];
  readonly receiptResults: (FilesResponse | Error)[] = [];

  receiptResponse(result: 'hit' | 'miss', receipt?: Record<string, unknown>): FilesResponse {
    return {
      ok: true,
      status: 200,
      headers: { get: name => name.toLowerCase() === 'x-sulla-publish-receipt' ? 'exact-v1' : null },
      json: async() => ({ protocol: 'exact-v1', result, ...(receipt ? { receipt } : {}) }),
    };
  }

  readonly request = vi.fn(async(path: string, options: { method: string; headers?: Record<string, string>; body?: string; cache?: RequestCache }): Promise<FilesResponse> => {
    this.calls.push({ path, method: options.method });
    if (path === HISTORICAL_RECEIPT_PATH) {
      const next = this.receiptResults.shift();
      if (next instanceof Error) throw next;
      return next ?? this.receiptResponse('miss');
    }
    if (options.method === 'GET') {
      if (this.detailFailure) return this.detailFailure;
      const id = decodeURIComponent(path.replace('/v1/files/', ''));
      const detail = this.details.get(id) ?? { id, deleted_at: null, published_version_id: null };
      return { ok: true, status: 200, json: async() => detail };
    }
    const next = this.actionResults.shift();
    if (next instanceof Error) throw next;
    return next ?? { ok: true, status: 200 };
  });

  posts(): string[] { return this.calls.filter(call => call.method === 'POST').map(call => call.path) }
}

class InlineApprovalFlowHarness {
  readonly table = new DecisionTable();
  readonly records = this.table.records;
  readonly repository = this.table.repository;
  readonly pending = this.table.pending;
  readonly files = new FakeFiles();
  // Chat-card delivery and the parent FYI are external side effects; keep them in memory so no test touches Postgres or the bus.
  readonly decisions = this.service();
  readonly errors: string[] = [];
  readonly publisher: FilesPublishDecisionApplier;
  readonly notifications: string[] = [];
  readonly wording = new PublishApprovalOutcomeMessage({ name: async() => 'Jonathon' });
  readonly coordinator = new PublishApprovalCoordinator(this.decisions, { deliver: async(_record, message) => { this.notifications.push(message); return true } }, this.wording);

  get request() { return this.files.request }
  get successfulDurableSettles() { return this.table.successfulDurableSettles }

  constructor(retry = new FilesPublishRetryPolicy([])) {
    this.publisher = new FilesPublishDecisionApplier(this.decisions, async() => ({ request: this.files.request }), message => this.errors.push(message), retry);
    this.publisher.start();
    this.coordinator.start();
  }

  service(): DecisionService {
    return new DecisionService(undefined, {
      decisions:         this.table.repository as any,
      pendingDecisions:  this.table.pending as any,
      parentFyiNotifier: { notify: vi.fn(async() => undefined) } as any,
      cardWriter:        { deliver: vi.fn(async() => true), replay: vi.fn(async() => [] as string[]) } as any,
      cardBackfillStore: { liveWithoutCard: vi.fn(async() => [] as DecisionRecord[]), addMissing: vi.fn(async() => false) },
    });
  }

  async ask(requestId: string, fileId: string, versionId: string, extra: Record<string, unknown> = {}) {
    return this.decisions.request({
      kind: 'approval', title: 'Publish?', toolName: 'files_request_publish', conversationId: 'chat-thread', channel: 'chat-channel',
      payload: { filesPublishRequestId: requestId, fileId, versionId, ...extra },
    }, 7 * 24 * 60 * 60_000);
  }

  async approve(record: DecisionRecord) {
    return this.decisions.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' });
  }

  async decide(action: 'approved' | 'denied' | 'expired') {
    const { record, result } = await this.decisions.request({
      kind: 'approval', title: "Activate agent 'coding-manager' v1.0.0?", toolName: 'files_request_publish',
      conversationId: 'chat-thread', channel: 'chat-channel', payload: { filesPublishRequestId: 'request/7', fileId: 'file-7', versionId: 'version-7' },
    }, 30 * 60_000);
    if (action === 'expired') await this.decisions.expire(record.id);
    else await this.decisions.resolve({ id: record.id, conversationId: record.conversationId, action }, { kind: 'human' });
    await expect(result).resolves.toMatchObject({ status: action });
    await vi.waitFor(() => expect(this.files.posts()).toHaveLength(1));
    await vi.waitFor(() => expect(this.notifications).toHaveLength(1));
    return record;
  }

  dispose(): void {
    this.publisher.dispose();
    this.coordinator.dispose();
  }
}

/** A bare decision feed for applier-only checks, backed by the same records it announces. */
class AnnouncedDecisions {
  private readonly listeners = new Set<(record: DecisionRecord) => void>();
  readonly records = new Map<string, DecisionRecord>();
  subscribe(next: (record: DecisionRecord) => void) { this.listeners.add(next); return () => { this.listeners.delete(next) } }
  announce(record: DecisionRecord): void { this.records.set(record.id, record); for (const listener of this.listeners) listener(record) }
  async find(id: string) { return this.records.get(id) }
  async publishApprovalsToApply() { return [] as DecisionRecord[] }
  async newerPublishApproval() { return undefined }
  async supersedeStalePublishApproval() { return false }
  async recordPublishOutcome() { return true }
  async markPublishRejectedInFiles() { return true }
}

describe('Files publish decision flow', () => {
  // risk: irreversible side effects — only an approved DecisionService record may activate a Files draft.
  it('approving the inline decision invokes the Files publish endpoint once and publishes', async() => {
    const flow = new InlineApprovalFlowHarness();
    try {
      const record = await flow.decide('approved');
      expect(record.route).toBeUndefined();
      expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F7/approve', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(flow.repository.settleDurablePublish).toHaveBeenCalledWith(record.id, 'approved', expect.objectContaining({ status: 'approved', answeredBy: { kind: 'human' }, payload: expect.objectContaining({ publishApprovalStatus: 'pending' }) }), expect.any(Number));
      expect(flow.records.get(record.id)).toMatchObject({ payload: { publishApprovalStatus: 'published', publishOutcome: { state: 'published', at: expect.any(Number) } }, error: null });
      expect(flow.notifications).toHaveLength(1);
      expect(flow.errors).toEqual([]);
      expect(flow.files.calls.some(call => call.path === HISTORICAL_RECEIPT_PATH)).toBe(false);
    } finally { flow.dispose() }
  });

  it('fails closed when an exact approval omits its explicit nullable review base', async() => {
    // risk: irreversible side effects — a persisted exact approval without its reviewed base must not probe or write Files.
    const flow = new InlineApprovalFlowHarness();
    try {
      const { record } = await flow.ask('request/missing-baseline', 'file-canonical', 'version-approved', {
        path: 'Use Cases/agents/coding-manager/prompt.md',
        publicationReview: {
          receiptCapability: 'exact-v1', collectionId: 'collection-canonical',
          path: 'Use Cases/agents/coding-manager/prompt.md', activeOccurrenceId: 'occurrence-reviewed',
        },
      });

      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('failed'));

      expect(flow.files.calls).toEqual([]);
      expect(flow.records.get(record.id)?.payload?.publishOutcome).toMatchObject({ state: 'failed', retryable: true });
    } finally { flow.dispose() }
  });

  it('does not treat an extended malformed MISS as permission to write Files', async() => {
    // risk: irreversible side effects — only the exact typed MISS envelope may authorize the locked publication write.
    const flow = new InlineApprovalFlowHarness();
    const path = 'Use Cases/agents/coding-manager/prompt.md';
    const publicationReview = {
      receiptCapability: 'exact-v1' as const, collectionId: 'collection-canonical', path,
      publishedVersionId: null, activeOccurrenceId: 'occurrence-reviewed',
    };
    try {
      const { record } = await flow.ask('request/malformed-miss', 'file-canonical', 'version-approved', {
        path, publishedVersionId: null, publicationReview,
      });
      flow.files.receiptResults.push({
        ok: true, status: 200,
        headers: { get: name => name.toLowerCase() === 'x-sulla-publish-receipt' ? 'exact-v1' : null },
        json: async() => ({ protocol: 'exact-v1', result: 'miss', fileId: 'different-file' }),
      });

      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('failed'));

      expect(flow.files.calls.map(call => call.path)).toEqual([HISTORICAL_RECEIPT_PATH]);
      expect(flow.records.get(record.id)?.payload?.publishOutcome).toMatchObject({ state: 'failed', retryable: true });
    } finally { flow.dispose() }
  });

  it('reconciles an exact receipt before checking newer-approval shortcuts', async() => {
    // risk: irreversible side effects — an already committed exact receipt must win before any stale-approval shortcut or second write.
    const flow = new InlineApprovalFlowHarness();
    const path = 'Use Cases/agents/coding-manager/prompt.md';
    const publicationReview = {
      receiptCapability: 'exact-v1' as const, collectionId: 'collection-canonical', path,
      publishedVersionId: null, activeOccurrenceId: 'occurrence-reviewed',
    };
    try {
      const { record } = await flow.ask('request/existing-receipt', 'file-canonical', 'version-approved', {
        path, publishedVersionId: null, publicationReview,
      });
      const receipt = {
        decisionId: record.id, requestId: 'request/existing-receipt', fileId: 'file-canonical', versionId: 'version-approved',
        collectionId: 'collection-canonical', path, reviewedPublishedVersionId: null,
        reviewedOccurrenceId: 'occurrence-reviewed', activeOccurrenceId: 'occurrence-published',
      };
      flow.files.receiptResults.push(flow.files.receiptResponse('hit', receipt));
      const newerApproval = vi.spyOn(flow.decisions, 'newerPublishApproval');

      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('published'));

      expect(newerApproval).not.toHaveBeenCalled();
      expect(flow.files.calls.map(call => call.path)).toEqual([HISTORICAL_RECEIPT_PATH]);
    } finally { flow.dispose() }
  });

  it('uses an exact receipt after a competing approval wins between a miss and the locked write', async() => {
    // risk: irreversible side effects — a generic HTTP 409 is not proof; only the second exact receipt may settle this approval as published.
    const flow = new InlineApprovalFlowHarness();
    const path = 'Use Cases/agents/coding-manager/prompt.md';
    const publicationReview = {
      receiptCapability: 'exact-v1' as const, collectionId: 'collection-canonical', path,
      publishedVersionId: null, activeOccurrenceId: 'occurrence-reviewed',
    };
    try {
      const { record } = await flow.ask('request/race', 'file-canonical', 'version-approved', {
        path, publishedVersionId: null, publicationReview,
      });
      const receipt = {
        decisionId: record.id, requestId: 'request/race', fileId: 'file-canonical', versionId: 'version-approved',
        collectionId: 'collection-canonical', path, reviewedPublishedVersionId: null,
        reviewedOccurrenceId: 'occurrence-reviewed', activeOccurrenceId: 'occurrence-published',
      };
      flow.files.receiptResults.push(flow.files.receiptResponse('miss'), flow.files.receiptResponse('hit', receipt));
      // Another exact-v1 decision committed after the first lookup. The 409 carries no receipt.
      flow.files.actionResults.push({ ok: false, status: 409, json: async() => ({ error: 'publish request is approved' }) });

      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('published'));

      expect(flow.files.calls.filter(call => call.path === HISTORICAL_RECEIPT_PATH)).toHaveLength(2);
      expect(flow.files.calls.filter(call => call.path.endsWith('/approve'))).toHaveLength(1);
      expect(flow.files.calls.some(call => call.path.endsWith('/reject'))).toBe(false);
      expect(flow.request).toHaveBeenCalledWith(HISTORICAL_RECEIPT_PATH, expect.objectContaining({
        method: 'POST', cache: 'no-store', headers: expect.objectContaining({ 'x-sulla-publish-receipt': 'exact-v1' }),
      }));
    } finally { flow.dispose() }
  });

  it('recovers a committed exact publication when the write response is lost', async() => {
    // risk: irreversible side effects — response loss after commit must reconcile by receipt and never publish a second time.
    const flow = new InlineApprovalFlowHarness(new FilesPublishRetryPolicy([0], async() => undefined));
    const path = 'Use Cases/agents/coding-manager/prompt.md';
    const publicationReview = {
      receiptCapability: 'exact-v1' as const, collectionId: 'collection-canonical', path,
      publishedVersionId: null, activeOccurrenceId: 'occurrence-reviewed',
    };
    try {
      const { record } = await flow.ask('request/lost-response', 'file-canonical', 'version-approved', {
        path, publishedVersionId: null, publicationReview,
      });
      const receipt = {
        decisionId: record.id, requestId: 'request/lost-response', fileId: 'file-canonical', versionId: 'version-approved',
        collectionId: 'collection-canonical', path, reviewedPublishedVersionId: null,
        reviewedOccurrenceId: 'occurrence-reviewed', activeOccurrenceId: 'occurrence-published',
      };
      flow.files.receiptResults.push(flow.files.receiptResponse('miss'), flow.files.receiptResponse('hit', receipt));
      flow.files.actionResults.push(new Error('response dropped after Files committed'));

      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('published'));

      expect(flow.files.calls.filter(call => call.path === HISTORICAL_RECEIPT_PATH)).toHaveLength(2);
      expect(flow.files.calls.filter(call => call.path.endsWith('/approve'))).toHaveLength(1);
      expect(flow.records.get(record.id)?.status).toBe('approved');
    } finally { flow.dispose() }
  });

  it.each([
    { label: 'first publish with no published version', requestId: 'request/base-null-current-null', baseline: null, current: null, status: 'published' },
    { label: 'first publish after another version appeared', requestId: 'request/base-null-current-version', baseline: null, current: 'version-other', status: 'superseded' },
    { label: 'unchanged published baseline', requestId: 'request/base-version-current-same', baseline: 'version-base', current: 'version-base', status: 'published' },
    { label: 'a different published version', requestId: 'request/base-version-current-other', baseline: 'version-base', current: 'version-newer', status: 'superseded' },
    { label: 'a non-null baseline followed by no published version', requestId: 'request/base-version-current-null', baseline: 'version-base', current: null, status: 'superseded' },
  ])('compares the current Files version to the approved baseline ($label)', async({ requestId, baseline, current, status }) => {
    // risk: irreversible side effects — never overwrite a published state that changed after the human approved this version.
    const flow = new InlineApprovalFlowHarness();
    flow.files.details.set('file-state', { id: 'file-state', deleted_at: null, published_version_id: current });
    try {
      const { record } = await flow.ask(requestId, 'file-state', 'version-approved', { publishedVersionId: baseline });
      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe(status));

      if (status === 'published') {
        expect(flow.files.posts()).toEqual([`/v1/files/publish-requests/${ encodeURIComponent(requestId) }/approve`]);
        expect(flow.records.get(record.id)?.status).toBe('approved');
      } else {
        expect(flow.files.posts()).toEqual([`/v1/files/publish-requests/${ encodeURIComponent(requestId) }/reject`]);
        expect(flow.records.get(record.id)).toMatchObject({ status: 'denied', payload: { publishApprovalStatus: 'superseded' } });
      }
    } finally { flow.dispose() }
  });

  it('denying resolves the same decision and rejects without calling the publish endpoint', async() => {
    // risk: irreversible side effects — a denial must never reach the publish endpoint.
    const flow = new InlineApprovalFlowHarness();
    try {
      const record = await flow.decide('denied');
      expect(record.route).toBeUndefined();
      expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F7/reject', expect.any(Object));
      expect(flow.repository.settleDurablePublish).toHaveBeenCalledWith(record.id, 'denied', expect.objectContaining({ status: 'denied', answeredBy: { kind: 'human' }, payload: expect.objectContaining({ publishApprovalStatus: 'declined' }) }), expect.any(Number));
      expect(flow.request).not.toHaveBeenCalledWith(expect.stringMatching(/\/approve$/), expect.anything());
      expect(flow.notifications).toHaveLength(1);
    } finally { flow.dispose() }
  });

  it('stores the optional decline note and delivers it to the requesting agent', async() => {
    // risk: consent and agent continuity — the requester must know why its human declined the publication.
    const flow = new InlineApprovalFlowHarness();
    try {
      const { record } = await flow.decisions.request({
        kind: 'approval', title: 'Publish?', toolName: 'files_request_publish', conversationId: 'chat-thread', channel: 'chat-channel',
        payload: { filesPublishRequestId: 'request/note', fileId: 'file-note', versionId: 'version-note' },
      }, 7 * 24 * 60 * 60_000);
      await flow.decisions.resolve({ id: record.id, conversationId: record.conversationId, action: 'denied', note: 'The manifest still exposes credentials.' }, { kind: 'human' });
      await vi.waitFor(() => expect(flow.notifications).toHaveLength(1));

      expect(flow.records.get(record.id)).toMatchObject({ note: 'The manifest still exposes credentials.' });
      expect(flow.notifications[0]).toContain('Note: The manifest still exposes credentials.');
    } finally { flow.dispose() }
  });

  it('marks a missing draft as failed instead of reporting it published', async() => {
    // risk: irreversible side effects — deleted or moved drafts must not produce a false published state.
    const flow = new InlineApprovalFlowHarness();
    flow.files.actionResults.push({ ok: false, status: 404 });
    try {
      const record = await flow.decide('approved');
      expect(flow.records.get(record.id)).toMatchObject({
        payload: { publishApprovalStatus: 'failed', error: 'The requested draft was deleted or moved before approval; nothing was published.' },
        error: 'The requested draft was deleted or moved before approval; nothing was published.',
      });
      expect(flow.notifications).toHaveLength(1);
    } finally { flow.dispose() }
  });

  it('keeps a transient apply failure un-published and retries idempotently', async() => {
    // risk: irreversible side effects — an uncertain Files response must be retryable without publishing twice or lying about success.
    const flow = new InlineApprovalFlowHarness();
    flow.files.actionResults.push(new Error('temporary network interruption'),
      { ok: false, status: 409, json: async() => ({ error: 'publish request is approved' }) });
    try {
      const { record } = await flow.decisions.request({
        kind: 'approval', title: 'Publish?', toolName: 'files_request_publish', conversationId: 'chat-thread', channel: 'chat-channel',
        payload: { filesPublishRequestId: 'request/retry', fileId: 'file-retry', versionId: 'version-retry' },
      }, 7 * 24 * 60 * 60_000);
      await flow.decisions.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' });
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishOutcome).toMatchObject({ state: 'failed', error: expect.any(String) }));

      const failed = flow.records.get(record.id)!;
      expect(PublishApprovalViewBuilder.fromRecord(failed).status).toBe('failed');
      expect(PublishApprovalViewBuilder.fromRecord(failed).error).toMatch(/unreachable/i);

      await flow.publisher.replayPending();
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishOutcome).toMatchObject({ state: 'published' }));
      expect(PublishApprovalViewBuilder.fromRecord(flow.records.get(record.id)!).status).toBe('published');
      expect(flow.files.posts()).toHaveLength(2);
    } finally { flow.dispose() }
  });

  it('fails closed when a replayed approval has no Files file id to verify', async() => {
    // risk: irreversible side effects — a corrupt persisted request id alone cannot establish the approved draft's current state.
    const flow = new InlineApprovalFlowHarness();
    const record: DecisionRecord = {
      id: 'missing-file-id', conversationId: 'chat-thread', channel: 'chat-channel', kind: 'approval', status: 'approved',
      title: 'Publish?', toolName: 'files_request_publish', createdAt: 100, expiresAt: 200,
      payload: { filesPublishRequestId: 'request/missing-file-id', versionId: 'version-unverified', publishedVersionId: null, publishApprovalStatus: 'pending' },
      answeredBy: { kind: 'human' },
    };
    flow.records.set(record.id, record);
    try {
      await flow.publisher.replayPending();
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('failed'));

      expect(flow.files.calls).toEqual([]);
      expect(flow.records.get(record.id)?.payload?.publishOutcome).toMatchObject({ state: 'failed', retryable: true });
    } finally { flow.dispose() }
  });

  it('fails closed when Files cannot provide the current published version', async() => {
    // risk: irreversible side effects — an incomplete Files read is not permission to publish an unverified draft.
    const flow = new InlineApprovalFlowHarness();
    flow.files.details.set('file-unreadable-state', { id: 'file-unreadable-state', deleted_at: null });
    try {
      const { record } = await flow.ask('request/unreadable-state', 'file-unreadable-state', 'version-unreadable', { publishedVersionId: null });
      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('failed'));

      expect(flow.files.posts()).toEqual([]);
      expect(flow.records.get(record.id)?.payload?.publishOutcome).toMatchObject({ state: 'failed', retryable: true });
    } finally { flow.dispose() }
  });

  it('refuses publication when the file was moved after the approval was requested', async() => {
    // risk: irreversible side effects — moving a Use Case changes which runtime path approval would activate.
    const flow = new InlineApprovalFlowHarness();
    flow.files.details.set('file-1', { path: 'Use Cases/agents/renamed/manifest.yaml', deleted_at: null, published_version_id: null });
    try {
      const { record } = await flow.decisions.request({
        kind: 'approval', title: 'Publish?', toolName: 'files_request_publish', conversationId: 'chat-thread', channel: 'chat-channel',
        payload: { filesPublishRequestId: 'request/moved', fileId: 'file-1', versionId: 'version-1', path: 'Use Cases/agents/original/manifest.yaml' },
      }, 7 * 24 * 60 * 60_000);
      await flow.decisions.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' });
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('failed'));

      expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2Fmoved/reject', expect.any(Object));
      expect(flow.request).not.toHaveBeenCalledWith(expect.stringMatching(/\/approve$/), expect.anything());
      expect(flow.records.get(record.id)?.error).toMatch(/moved after this approval/);
    } finally { flow.dispose() }
  });

  it('expiry rejects the Files request and surfaces an expired result', async() => {
    // risk: irreversible side effects — an expired approval must fail closed and reject the Files request.
    const flow = new InlineApprovalFlowHarness();
    try {
      const record = await flow.decide('expired');
      expect(record.route).toBeUndefined();
      expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F7/reject', expect.any(Object));
      expect(flow.repository.expirePending).toHaveBeenCalledWith(record.id);
      expect(flow.notifications).toEqual([`[Human decision] The request to publish "Activate agent 'coding-manager' v1.0.0" (decision ${ record.id }) expired: request a fresh publish if still needed.`]);
    } finally { flow.dispose() }
  });

  it('reconciles an expired persisted approval into a Files rejection and outcome message after restart', async() => {
    // risk: irreversible side effects — an approval that expired while Desktop was closed must reject the Files request and notify its asker.
    const flow = new InlineApprovalFlowHarness();
    const expired: DecisionRecord = {
      id: 'expired-after-restart', conversationId: 'child-thread', channel: 'root-channel',
      kind: 'approval', status: 'expired', title: 'Publish?', toolName: 'files_request_publish', createdAt: 100, expiresAt: 200,
      payload: { filesPublishRequestId: 'request/8' },
      requestedBy: { agentId: 'codex-luna-worker', label: 'Publish the agent', jobId: 'job-1', taskIndex: 0 },
    };
    flow.table.records.set(expired.id, { ...expired, status: 'pending' });
    flow.pending.expireOpenDecisions.mockImplementationOnce(async() => {
      flow.table.records.set(expired.id, expired);
      return [expired];
    });
    try {
      await flow.decisions.list();
      await vi.waitFor(() => expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F8/reject', expect.any(Object)));
      await vi.waitFor(() => expect(flow.notifications).toEqual([
        '[Human decision] The request to publish "Publish" (decision expired-after-restart) expired: request a fresh publish if still needed.',
      ]));
      expect(flow.pending.expireOpenDecisions).toHaveBeenCalled();
    } finally { flow.dispose() }
  });

  it('expires an overdue publish approval at startup and on the next sweep with nobody opening Decide', async() => {
    // risk: irreversible side effects — after a restart nothing else times a 7-day approval, so the startup sweep must reject it in Files and tell its asker.
    const flow = new InlineApprovalFlowHarness();
    const expired = (id: string, requestId: string): DecisionRecord => ({
      id, conversationId: 'child-thread', channel: 'root-channel',
      kind: 'approval', status: 'expired', title: 'Publish?', toolName: 'files_request_publish', createdAt: 100, expiresAt: 200,
      payload: { filesPublishRequestId: requestId },
      requestedBy: { agentId: 'codex-luna-worker', label: 'Publish the agent', jobId: 'job-1', taskIndex: 0 },
    });
    flow.pending.expireOpenDecisions.mockResolvedValueOnce([expired('expired-while-closed', 'request/8')]);
    const ticks: (() => void)[] = [];
    const sweeper = new DecisionExpirySweeper(flow.decisions, { every: (_ms, tick) => { ticks.push(tick); return () => undefined } });
    try {
      await vi.waitFor(() => expect(flow.pending.publishApprovalsToApply).toHaveBeenCalledTimes(1));
      sweeper.start();
      const startupReads = flow.pending.publishApprovalsToApply.mock.calls.length;
      await vi.waitFor(() => expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F8/reject', expect.any(Object)));
      await vi.waitFor(() => expect(flow.notifications).toEqual([
        '[Human decision] The request to publish "Publish" (decision expired-while-closed) expired: request a fresh publish if still needed.',
      ]));

      flow.pending.expireOpenDecisions.mockResolvedValueOnce([expired('expired-while-open', 'request/9')]);
      ticks[0]();
      await vi.waitFor(() => expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F9/reject', expect.any(Object)));
      await vi.waitFor(() => expect(flow.notifications).toHaveLength(2));
      expect(flow.pending.publishApprovalsToApply).toHaveBeenCalledTimes(startupReads);
    } finally { sweeper.dispose(); flow.dispose() }
  });

  it('resolves and publishes from a persisted record after restart with no in-memory waiter', async() => {
    // risk: irreversible side effects — a durable publish decision cannot become unresolvable when the Desktop process restarts.
    const flow = new InlineApprovalFlowHarness();
    const { record } = await flow.decisions.request({
      kind: 'approval', title: 'Publish?', toolName: 'files_request_publish', conversationId: 'child-thread', channel: 'root-channel',
      payload: { filesPublishRequestId: 'request/7', fileId: 'file-7', versionId: 'version-7' },
      requestedBy: { agentId: 'codex-luna-worker', label: 'Publish the agent', jobId: 'job-1', taskIndex: 0 },
    }, 7 * 24 * 60 * 60_000);
    const restarted = new DecisionService(undefined, { decisions: flow.repository as any, pendingDecisions: flow.pending as any });
    const publisher = new FilesPublishDecisionApplier(restarted, async() => ({ request: flow.request }), message => flow.errors.push(message), new FilesPublishRetryPolicy([]));
    const notifications: string[] = [];
    const coordinator = new PublishApprovalCoordinator(restarted, { deliver: async(_decision, message) => { notifications.push(message); return true } }, flow.wording);
    publisher.start();
    coordinator.start();
    try {
      await expect(restarted.resolve({ id: record.id, conversationId: 'child-thread', action: 'approved' }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
      await vi.waitFor(() => expect(notifications).toHaveLength(1));
      expect(flow.files.posts()).toEqual(['/v1/files/publish-requests/request%2F7/approve']);
    } finally { publisher.dispose(); coordinator.dispose(); flow.dispose() }
  });

  it('applies one Files action when Decide and the inline card approve concurrently', async() => {
    // risk: irreversible side effects — simultaneous UI surfaces must never publish a draft twice.
    const flow = new InlineApprovalFlowHarness();
    try {
      const { record, result } = await flow.decisions.request({
        kind: 'approval', title: 'Publish?', toolName: 'files_request_publish', conversationId: 'chat-thread', channel: 'chat-channel',
        payload: { filesPublishRequestId: 'request/7', fileId: 'file-1', versionId: 'version-1' },
      }, 7 * 24 * 60 * 60_000);
      const receipts = await Promise.all([
        flow.decisions.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' }),
        flow.decisions.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' }),
      ]);
      await expect(result).resolves.toMatchObject({ status: 'approved' });
      await vi.waitFor(() => expect(flow.files.posts()).toHaveLength(1));
      expect(receipts.filter(receipt => receipt.settled)).toHaveLength(2);
      expect(receipts.filter(receipt => receipt.reason === 'This decision was already settled.')).toHaveLength(1);
      expect(flow.successfulDurableSettles).toBe(1);
    } finally { flow.dispose() }
  });

  it('makes one Files call when the same approved decision is announced twice', async() => {
    // risk: irreversible side effects — a repeated decision event (two windows, a retry) must never publish a draft twice.
    const feed = new AnnouncedDecisions();
    const request = vi.fn(async(_path: string, options: { method: string }): Promise<FilesResponse> => options.method === 'GET'
      ? { ok: true, status: 200, json: async() => ({ deleted_at: null, published_version_id: null }) }
      : { ok: true, status: 200 });
    const publisher = new FilesPublishDecisionApplier(feed, async() => ({ request }), () => undefined, new FilesPublishRetryPolicy([]));
    const approved: DecisionRecord = {
      id: 'decision-twice', conversationId: 'chat-thread', channel: 'chat-channel', kind: 'approval', status: 'approved',
      title: 'Publish?', toolName: 'files_request_publish', createdAt: 100, expiresAt: 200,
      payload: { filesPublishRequestId: 'request/9', fileId: 'file-9', versionId: 'version-9', publishedVersionId: null, publishApprovalStatus: 'pending' },
      answeredBy: { kind: 'human' },
    };
    publisher.start();
    try {
      feed.announce(approved);
      feed.announce({ ...approved });
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F9/approve', expect.any(Object)));
      expect(request.mock.calls.filter(([, options]) => options.method === 'POST').map(([path]) => path))
        .toEqual(['/v1/files/publish-requests/request%2F9/approve']);
    } finally { publisher.dispose() }
  });

  it('refuses non-human and actorless approvals while applying human approvals and denials', async() => {
    // risk: irreversible side effects — missing attribution is not proof of human approval and must never trigger Files publication.
    const feed = new AnnouncedDecisions();
    const request = vi.fn(async(_path: string, options: { method: string }): Promise<FilesResponse> => options.method === 'GET'
      ? { ok: true, status: 200, json: async() => ({ deleted_at: null, published_version_id: null }) }
      : { ok: true, status: 200 });
    const publisher = new FilesPublishDecisionApplier(feed, async() => ({ request }), () => undefined, new FilesPublishRetryPolicy([]));
    const decision = (id: string, answeredBy?: DecisionRecord['answeredBy']): DecisionRecord => ({
      id, conversationId: 'chat-thread', channel: 'chat-channel', kind: 'approval', status: 'approved',
      title: 'Publish?', toolName: 'files_request_publish', createdAt: 100, expiresAt: 200,
      payload: { filesPublishRequestId: id, fileId: `file-${ id }`, versionId: `version-${ id }`, publishedVersionId: null, publishApprovalStatus: 'pending' },
      ...(answeredBy ? { answeredBy } : {}),
    });
    publisher.start();
    try {
      feed.announce({ ...decision('agent-approval'), answeredBy: { kind: 'agent', agentId: 'codex-worker' } });
      await Promise.resolve();
      expect(request).not.toHaveBeenCalled();
      feed.announce({ ...decision('agent-denial'), status: 'denied', answeredBy: { kind: 'agent', agentId: 'codex-worker' } });
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/v1/files/publish-requests/agent-denial/reject', expect.any(Object)));
      expect(request).not.toHaveBeenCalledWith(expect.stringMatching(/\/approve$/), expect.anything());
      feed.announce(decision('actorless-approval'));
      await Promise.resolve();
      expect(request).not.toHaveBeenCalledWith(expect.stringMatching(/\/approve$/), expect.anything());
      feed.announce(decision('human-approval', { kind: 'human' }));
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/v1/files/publish-requests/human-approval/approve', expect.any(Object)));
      expect(request.mock.calls.filter(([, options]) => options.method === 'POST').map(([path]) => path))
        .toEqual(['/v1/files/publish-requests/agent-denial/reject', '/v1/files/publish-requests/human-approval/approve']);
    } finally { publisher.dispose() }
  });

  it('keeps the Files request pending and the failure retryable when the draft check gets a 503', async() => {
    // risk: irreversible side effects — a transient Files outage must never permanently reject an approved request.
    const flow = new InlineApprovalFlowHarness();
    flow.files.detailFailure = { ok: false, status: 503, json: async() => ({ code: 'FILES_DB_RETRYABLE' }) };
    try {
      const { record } = await flow.ask('request/503', 'file-503', 'version-503', { path: 'Use Cases/agents/a/manifest.yaml', publishedVersionId: null });
      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('failed'));

      expect(flow.files.posts()).toEqual([]);
      expect(flow.records.get(record.id)?.payload?.publishOutcome).toMatchObject({ state: 'failed', retryable: true });
      expect(PublishApprovalViewBuilder.fromRecord(flow.records.get(record.id)!).status).toBe('failed');

      flow.files.detailFailure = undefined;
      await flow.publisher.replayPending();
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('published'));
      expect(flow.files.posts()).toEqual(['/v1/files/publish-requests/request%2F503/approve']);
    } finally { flow.dispose() }
  });

  it('retries an uncertain Files answer in process and tells the agent once when it then publishes', async() => {
    // risk: irreversible side effects — a brief Files outage must not leave an approved draft failed or send contradictory messages.
    const flow = new InlineApprovalFlowHarness(new FilesPublishRetryPolicy([0, 0]));
    flow.files.actionResults.push({ ok: false, status: 503 }, new Error('socket hang up'), { ok: true, status: 200 });
    try {
      const { record } = await flow.ask('request/retry-ok', 'file-r', 'version-r');
      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('published'));
      await vi.waitFor(() => expect(flow.notifications).toHaveLength(1));

      expect(flow.files.posts()).toHaveLength(3);
      expect(flow.notifications[0]).toMatch(/approved and published/);
      expect(flow.repository.updatePublishOutcome).toHaveBeenCalledTimes(1);
    } finally { flow.dispose() }
  });

  it('refuses publication of a trashed draft and rejects its Files request', async() => {
    // risk: irreversible side effects — Files still describes trashed files (200 + deleted_at); a trashed draft must never go live.
    const flow = new InlineApprovalFlowHarness();
    flow.files.details.set('file-trash', { id: 'file-trash', path: 'Use Cases/agents/a/manifest.yaml', deleted_at: '2026-11-29T00:00:00Z', published_version_id: null });
    try {
      const { record } = await flow.ask('request/trash', 'file-trash', 'version-trash', { path: 'Use Cases/agents/a/manifest.yaml' });
      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('failed'));

      expect(flow.files.posts()).toEqual(['/v1/files/publish-requests/request%2Ftrash/reject']);
      expect(flow.records.get(record.id)?.payload?.publishOutcome).toMatchObject({ state: 'failed', retryable: false });
      expect(flow.records.get(record.id)?.error).toMatch(/trash/);
    } finally { flow.dispose() }
  });

  it('supersedes a failed approval when a newer draft is requested, so a restart never publishes it', async() => {
    // risk: irreversible side effects — an old approved draft must never overwrite the newer version the human approved later.
    const flow = new InlineApprovalFlowHarness();
    flow.files.actionResults.push(new Error('Files offline'));
    try {
      const { record: v1 } = await flow.ask('request/v1', 'file-s', 'version-1', { publishedVersionId: null });
      await flow.approve(v1);
      await vi.waitFor(() => expect(flow.records.get(v1.id)?.payload?.publishApprovalStatus).toBe('failed'));

      const { record: v2 } = await flow.ask('request/v2', 'file-s', 'version-2', { publishedVersionId: null, draftVersionLabel: 'v2' });
      await vi.waitFor(() => expect(flow.files.posts()).toContain('/v1/files/publish-requests/request%2Fv1/reject'));
      expect(flow.records.get(v1.id)).toMatchObject({ status: 'denied', payload: { publishApprovalStatus: 'superseded', supersededBy: { decisionId: v2.id, versionId: 'version-2', versionLabel: 'v2' } } });
      expect(PublishApprovalViewBuilder.fromRecord(flow.records.get(v1.id)!).status).toBe('superseded');

      await flow.approve(v2);
      await vi.waitFor(() => expect(flow.records.get(v2.id)?.payload?.publishApprovalStatus).toBe('published'));
      await flow.publisher.replayPending();
      const approvals = flow.files.posts().filter(path => path.endsWith('/approve'));
      expect(approvals).toEqual(['/v1/files/publish-requests/request%2Fv1/approve', '/v1/files/publish-requests/request%2Fv2/approve']);
    } finally { flow.dispose() }
  });

  it('supersedes a retry after restart when Files reports no published version against a non-null baseline', async() => {
    // risk: irreversible side effects — restart replay must not publish over a changed state just because Files now reports null.
    const beforeRestart = new InlineApprovalFlowHarness();
    beforeRestart.files.details.set('file-restart-null', { id: 'file-restart-null', deleted_at: null, published_version_id: 'version-base' });
    beforeRestart.files.actionResults.push(new Error('Files offline'));
    try {
      const { record } = await beforeRestart.ask('request/restart-null', 'file-restart-null', 'version-approved', { publishedVersionId: 'version-base' });
      await beforeRestart.approve(record);
      await vi.waitFor(() => expect(beforeRestart.records.get(record.id)?.payload?.publishOutcome).toMatchObject({ state: 'failed', retryable: true }));

      const restarted = new InlineApprovalFlowHarness();
      restarted.records.set(record.id, beforeRestart.records.get(record.id)!);
      try {
        await restarted.publisher.replayPending();
        await vi.waitFor(() => expect(restarted.records.get(record.id)?.payload?.publishApprovalStatus).toBe('superseded'));
        expect(restarted.records.get(record.id)).toMatchObject({ status: 'denied', payload: { publishApprovalStatus: 'superseded' } });
        expect(restarted.files.posts()).toEqual(['/v1/files/publish-requests/request%2Frestart-null/reject']);
      } finally { restarted.dispose() }
    } finally { beforeRestart.dispose() }
  });

  it('supersedes a stale retry on restart when Files already published a different version', async() => {
    // risk: irreversible side effects — startup replay must check what Files has live before re-applying an old approval.
    const flow = new InlineApprovalFlowHarness();
    flow.files.details.set('file-live', { id: 'file-live', deleted_at: null, published_version_id: 'version-base' });
    flow.files.actionResults.push(new Error('Files offline'));
    try {
      const { record } = await flow.ask('request/old', 'file-live', 'version-old', { publishedVersionId: 'version-base' });
      await flow.approve(record);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('failed'));

      flow.files.details.set('file-live', { id: 'file-live', deleted_at: null, published_version_id: 'version-newer' });
      const restarted = new InlineApprovalFlowHarness();
      restarted.table.records.set(record.id, flow.records.get(record.id)!);
      restarted.files.details.set('file-live', { id: 'file-live', deleted_at: null, published_version_id: 'version-newer' });
      try {
        await restarted.publisher.replayPending();
        await vi.waitFor(() => expect(restarted.records.get(record.id)?.status).toBe('denied'));
        expect(restarted.records.get(record.id)?.payload).toMatchObject({ publishApprovalStatus: 'superseded', supersededBy: { decisionId: '', versionId: 'version-newer' } });
        await vi.waitFor(() => expect(restarted.files.posts()).toEqual(['/v1/files/publish-requests/request%2Fold/reject']));
        await vi.waitFor(() => expect(restarted.notifications).toHaveLength(1));
        expect(restarted.notifications[0]).toMatch(/newer version was published/);
      } finally { restarted.dispose() }
    } finally { flow.dispose() }
  });

  it('replays nothing for legacy or already-handled history and sends no stale outcome messages on restart', async() => {
    // risk: data accuracy — an upgrade must not re-publish old approvals or flood agents with days-old decisions.
    const flow = new InlineApprovalFlowHarness();
    flow.dispose();
    const base = { conversationId: 'chat-thread', channel: 'chat-channel', kind: 'approval' as const, title: 'Publish?', toolName: 'files_request_publish', createdAt: 100, expiresAt: 200, answeredBy: { kind: 'human' as const } };
    const history: DecisionRecord[] = [
      { ...base, id: 'legacy-approved', status: 'approved', payload: { filesPublishRequestId: 'r1', fileId: 'f1', versionId: 'v1' } },
      { ...base, id: 'legacy-denied', status: 'denied', payload: { filesPublishRequestId: 'r2' } },
      { ...base, id: 'legacy-expired', status: 'expired', payload: { filesPublishRequestId: 'r3' } },
      { ...base, id: 'handled-denied', status: 'denied', payload: { filesPublishRequestId: 'r4', publishApprovalStatus: 'declined', filesRejectedAt: 150, outcomeDelivered: { state: 'declined', at: 150 } } },
      { ...base, id: 'final-failure', status: 'approved', payload: { filesPublishRequestId: 'r5', publishApprovalStatus: 'failed', publishOutcome: { state: 'failed', at: 150, error: 'moved', retryable: false }, outcomeDelivered: { state: 'failed', at: 150 } } },
      { ...base, id: 'published', status: 'approved', payload: { filesPublishRequestId: 'r6', publishApprovalStatus: 'published', publishOutcome: { state: 'published', at: 150 }, outcomeDelivered: { state: 'published', at: 150 } } },
    ];
    const restarted = new InlineApprovalFlowHarness();
    for (const record of history) restarted.table.records.set(record.id, record);
    try {
      await restarted.publisher.replayPending();
      await restarted.decisions.reconcileExpired();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(restarted.files.calls).toEqual([]);
      expect(restarted.notifications).toEqual([]);
    } finally { restarted.dispose() }

    // Even if the history is announced again (another window, an over-broad read), nothing old is applied or retold.
    const feed = new AnnouncedDecisions();
    const request = vi.fn(async() => ({ ok: true, status: 200 }));
    const told: string[] = [];
    const publisher = new FilesPublishDecisionApplier(feed, async() => ({ request }), () => undefined, new FilesPublishRetryPolicy([]));
    const coordinator = new PublishApprovalCoordinator({ subscribe: listener => feed.subscribe(listener), markPublishOutcomeDelivered: async() => true },
      { deliver: async(_record, message) => { told.push(message); return true } }, restarted.wording);
    publisher.start();
    coordinator.start();
    try {
      for (const record of history.filter(record => record.status === 'approved' || record.payload?.filesRejectedAt)) feed.announce(record);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(request).not.toHaveBeenCalled();
      expect(told).toEqual([]);
    } finally { publisher.dispose(); coordinator.dispose() }
  });

  it('sends one clear follow-up when a retried publish succeeds after its failure was already told', async() => {
    // risk: agent continuity — a later success must correct the earlier failure once, without repeating it.
    const flow = new InlineApprovalFlowHarness();
    flow.files.actionResults.push(new Error('Files offline'));
    try {
      const { record } = await flow.ask('request/follow', 'file-follow', 'version-follow');
      await flow.approve(record);
      await vi.waitFor(() => expect(flow.notifications).toHaveLength(1));
      expect(flow.notifications[0]).toMatch(/could not publish/);
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.outcomeDelivered).toMatchObject({ state: 'failed' }));

      const restarted = new InlineApprovalFlowHarness();
      restarted.table.records.set(record.id, flow.records.get(record.id)!);
      try {
        await restarted.publisher.replayPending();
        await vi.waitFor(() => expect(restarted.notifications).toHaveLength(1));
        expect(restarted.notifications[0]).toMatch(/^\[Human decision\] Update: .* is now published/);
        await restarted.publisher.replayPending();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(restarted.notifications).toHaveLength(1);
      } finally { restarted.dispose() }
    } finally { flow.dispose() }
  });

  it('defers a publish approval without settling it, then still publishes on a later approval', async() => {
    // risk: irreversible side effects — Defer in Decide must keep the request open and must not touch Files.
    const flow = new InlineApprovalFlowHarness();
    try {
      const { record } = await flow.ask('request/defer', 'file-defer', 'version-defer');
      await expect(flow.decisions.resolve({ id: record.id, conversationId: record.conversationId, action: 'deferred' }, { kind: 'human' }))
        .resolves.toMatchObject({ settled: true });
      expect(flow.records.get(record.id)).toMatchObject({ status: 'deferred' });
      expect(flow.records.get(record.id)?.settledAt).toBeUndefined();
      expect(PublishApprovalViewBuilder.fromRecord(flow.records.get(record.id)!).status).toBe('pending');
      expect(flow.files.calls).toEqual([]);

      await expect(flow.approve(record)).resolves.toMatchObject({ settled: true });
      await vi.waitFor(() => expect(flow.records.get(record.id)?.payload?.publishApprovalStatus).toBe('published'));
      expect(flow.files.posts()).toEqual(['/v1/files/publish-requests/request%2Fdefer/approve']);
    } finally { flow.dispose() }
  });
});
