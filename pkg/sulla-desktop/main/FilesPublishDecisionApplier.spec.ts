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
import { FilesPublishDecisionApplier } from './FilesPublishDecisionApplier';

class InlineApprovalFlowHarness {
  readonly records = new Map<string, DecisionRecord>();
  successfulDurableSettles = 0;
  readonly repository = {
    insert: vi.fn(async(record: DecisionRecord) => { this.records.set(record.id, record) }),
    settle: vi.fn(async(id: string, _action: string, next: DecisionRecord) => {
      const previous = this.records.get(id);
      if (!previous || previous.status !== 'pending') return false;
      this.records.set(id, next);
      return true;
    }),
    settleDurablePublish: vi.fn(async(id: string, _action: string, next: DecisionRecord, now: number) => {
      const previous = this.records.get(id);
      if (!previous || previous.status !== 'pending' || now >= previous.expiresAt) return false;
      this.records.set(id, next);
      this.successfulDurableSettles += 1;
      return true;
    }),
    updatePublishOutcome: vi.fn(async(id: string, next: DecisionRecord) => {
      const previous = this.records.get(id);
      const outcome = previous?.payload?.publishOutcome;
      const outcomeState = outcome && typeof outcome === 'object' ? (outcome as Record<string, unknown>).state : undefined;
      if (!previous || previous.status !== 'approved' || outcomeState === 'published'
          || previous.payload?.publishApprovalStatus === 'published' || outcomeState !== undefined && outcomeState !== 'failed') return false;
      this.records.set(id, next);
      return true;
    }),
    expirePending: vi.fn(async(id: string) => {
      const previous = this.records.get(id);
      if (!previous || !['pending', 'deferred'].includes(previous.status)) return undefined;
      const expired = { ...previous, status: 'expired' };
      this.records.set(id, expired);
      return expired;
    }),
    listRecent: vi.fn(async() => [...this.records.values()]),
  };
  readonly pending = {
    ancestry: vi.fn(async() => []),
    findById: vi.fn(async(id: string) => this.records.get(id)),
    openPublishApprovalsForFile: vi.fn(async(fileId: string) => [...this.records.values()]
      .filter(record => ['pending', 'deferred'].includes(record.status) && record.payload?.fileId === fileId)),
    expireOpenDecisions: vi.fn(async() => [] as DecisionRecord[]),
  };
  // Chat-card delivery and the parent FYI are external side effects; keep them in memory so no test touches Postgres or the bus.
  readonly decisions = new DecisionService(undefined, {
    decisions:         this.repository as any,
    pendingDecisions:  this.pending as any,
    parentFyiNotifier: { notify: vi.fn(async() => undefined) } as any,
    cardWriter:        { deliver: vi.fn(async() => true), replay: vi.fn(async() => [] as string[]) } as any,
    cardBackfillStore: { liveWithoutCard: vi.fn(async() => [] as DecisionRecord[]), addMissing: vi.fn(async() => false) },
  });
  readonly request = vi.fn(async() => ({ ok: true, status: 200 }));
  readonly errors: string[] = [];
  readonly publisher = new FilesPublishDecisionApplier(this.decisions, async() => ({ request: this.request }), message => this.errors.push(message));
  readonly notifications: string[] = [];
  readonly wording = new PublishApprovalOutcomeMessage({ name: async() => 'Jonathon' });
  readonly coordinator = new PublishApprovalCoordinator(this.decisions, { deliver: async(_record, message) => { this.notifications.push(message); return true } }, this.wording);

  constructor() {
    this.publisher.start();
    this.coordinator.start();
  }

  async decide(action: 'approved' | 'denied' | 'expired') {
    const { record, result } = await this.decisions.request({
      kind: 'approval', title: "Activate agent 'coding-manager' v1.0.0?", toolName: 'files_request_publish',
      conversationId: 'chat-thread', channel: 'chat-channel', payload: { filesPublishRequestId: 'request/7', fileId: 'file-7', versionId: 'version-7' },
    }, 30 * 60_000);
    if (action === 'expired') await this.decisions.expire(record.id);
    else await this.decisions.resolve({ id: record.id, conversationId: record.conversationId, action }, { kind: 'human' });
    await expect(result).resolves.toMatchObject({ status: action });
    await vi.waitFor(() => expect(this.request).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(this.notifications).toHaveLength(1));
    return record;
  }

  dispose(): void {
    this.publisher.dispose();
    this.coordinator.dispose();
  }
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
    flow.request.mockResolvedValueOnce({ ok: false, status: 404 });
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
    flow.request.mockRejectedValueOnce(new Error('temporary network interruption'))
      .mockResolvedValueOnce({ ok: false, status: 409, json: async() => ({ error: 'publish request is approved' }) });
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
      expect(flow.request).toHaveBeenCalledTimes(2);
    } finally { flow.dispose() }
  });

  it('refuses publication when the file was moved after the approval was requested', async() => {
    // risk: irreversible side effects — moving a Use Case changes which runtime path approval would activate.
    const flow = new InlineApprovalFlowHarness();
    flow.request.mockResolvedValueOnce({ ok: true, status: 200, json: async() => ({ path: 'Use Cases/agents/renamed/manifest.yaml' }) } as any);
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
    flow.pending.expireOpenDecisions.mockResolvedValue([expired]);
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
      await vi.waitFor(() => expect(flow.repository.listRecent).toHaveBeenCalledTimes(1));
      sweeper.start();
      const startupReads = flow.repository.listRecent.mock.calls.length;
      await vi.waitFor(() => expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F8/reject', expect.any(Object)));
      await vi.waitFor(() => expect(flow.notifications).toEqual([
        '[Human decision] The request to publish "Publish" (decision expired-while-closed) expired: request a fresh publish if still needed.',
      ]));

      flow.pending.expireOpenDecisions.mockResolvedValueOnce([expired('expired-while-open', 'request/9')]);
      ticks[0]();
      await vi.waitFor(() => expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F9/reject', expect.any(Object)));
      await vi.waitFor(() => expect(flow.notifications).toHaveLength(2));
      expect(flow.repository.listRecent).toHaveBeenCalledTimes(startupReads);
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
    const publisher = new FilesPublishDecisionApplier(restarted, async() => ({ request: flow.request }), message => flow.errors.push(message));
    const notifications: string[] = [];
    const coordinator = new PublishApprovalCoordinator(restarted, { deliver: async(_decision, message) => { notifications.push(message); return true } }, flow.wording);
    publisher.start();
    coordinator.start();
    try {
      await expect(restarted.resolve({ id: record.id, conversationId: 'child-thread', action: 'approved' }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
      await vi.waitFor(() => expect(flow.request).toHaveBeenCalledTimes(1));
      expect(flow.request).toHaveBeenCalledWith('/v1/files/publish-requests/request%2F7/approve', expect.any(Object));
      expect(notifications).toHaveLength(1);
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
      await vi.waitFor(() => expect(flow.request).toHaveBeenCalledTimes(1));
      expect(receipts.filter(receipt => receipt.settled)).toHaveLength(2);
      expect(receipts.filter(receipt => receipt.reason === 'This decision was already settled.')).toHaveLength(1);
      expect(flow.successfulDurableSettles).toBe(1);
    } finally { flow.dispose() }
  });

  it('makes one Files call when the same approved decision is announced twice', async() => {
    // risk: irreversible side effects — a repeated decision event (two windows, a retry) must never publish a draft twice.
    let listener: ((record: DecisionRecord) => void) | undefined;
    const request = vi.fn(async() => ({ ok: true, status: 200 }));
    const publisher = new FilesPublishDecisionApplier(
      { subscribe: (next) => { listener = next; return () => { listener = undefined } } },
      async() => ({ request }), () => undefined,
    );
    const approved: DecisionRecord = {
      id: 'decision-twice', conversationId: 'chat-thread', channel: 'chat-channel', kind: 'approval', status: 'approved',
      title: 'Publish?', toolName: 'files_request_publish', createdAt: 100, expiresAt: 200, payload: { filesPublishRequestId: 'request/9' },
      answeredBy: { kind: 'human' },
    };
    publisher.start();
    try {
      listener?.(approved);
      listener?.({ ...approved });
      await vi.waitFor(() => expect(request).toHaveBeenCalled());
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(1);
    } finally { publisher.dispose() }
  });

  it('refuses non-human and actorless approvals while applying human approvals and denials', async() => {
    // risk: irreversible side effects — missing attribution is not proof of human approval and must never trigger Files publication.
    let listener: ((record: DecisionRecord) => void) | undefined;
    const request = vi.fn(async() => ({ ok: true, status: 200 }));
    const publisher = new FilesPublishDecisionApplier(
      { subscribe: (next) => { listener = next; return () => { listener = undefined } } },
      async() => ({ request }), () => undefined,
    );
    const decision = (id: string, answeredBy?: DecisionRecord['answeredBy']): DecisionRecord => ({
      id, conversationId: 'chat-thread', channel: 'chat-channel', kind: 'approval', status: 'approved',
      title: 'Publish?', toolName: 'files_request_publish', createdAt: 100, expiresAt: 200,
      payload: { filesPublishRequestId: id },
      ...(answeredBy ? { answeredBy } : {}),
    });
    publisher.start();
    try {
      listener?.({ ...decision('agent-approval'), answeredBy: { kind: 'agent', agentId: 'codex-worker' } });
      await Promise.resolve();
      expect(request).not.toHaveBeenCalled();
      listener?.({ ...decision('agent-denial'), status: 'denied', answeredBy: { kind: 'agent', agentId: 'codex-worker' } });
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/v1/files/publish-requests/agent-denial/reject', expect.any(Object)));
      expect(request).not.toHaveBeenCalledWith(expect.stringMatching(/\/approve$/), expect.anything());
      listener?.(decision('actorless-approval'));
      await Promise.resolve();
      expect(request).not.toHaveBeenCalledWith(expect.stringMatching(/\/approve$/), expect.anything());
      listener?.(decision('human-approval', { kind: 'human' }));
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      expect(request).toHaveBeenCalledWith('/v1/files/publish-requests/human-approval/approve', expect.any(Object));
    } finally { publisher.dispose() }
  });
});
