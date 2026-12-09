// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { HumanDecisionRepository } from '../../../app/Repositories/HumanDecisionRepository';
import { PendingDecisionRepository } from '../../../repositories/PendingDecisionRepository';
import { FilesPublishBatch } from '@pkg/main/FilesPublishBatch';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type { PublishBatch } from '@pkg/shared/publishBatch';

const item = { fileId: '00000000-0000-0000-0000-000000000001', versionId: '00000000-0000-0000-0000-000000000002' };
const path = 'Use Cases/agents/team/agent.json';
const receipt = '00000000-0000-0000-0000-000000000003';

class FilesFixture {
  role = 'manage';
  draft = item.versionId;
  posts: string[] = [];
  readonly started = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();

  async currentAuthorityId() { return 'owner' }

  async request(url: string, init?: RequestInit) {
    if (!init) {
      if (url.startsWith('/v1/files/publish-requests?')) return Response.json({ requests: [] });
      return Response.json({ path, draft_version_id: this.draft, published_version_id: null, access: { role: this.role } });
    }
    if (url.endsWith('/publish-request')) {
      this.posts.push(url);
      if (this.posts.length === 1) {
        this.started.resolve();
        await this.release.promise;
        return new Response(null, { status: 503 });
      }
      return Response.json({ id: receipt }, { headers: { 'x-sulla-publish-review': 'locked-v1' } });
    }
    return new Response(null, { status: 204 });
  }
}

class DecideFixture {
  readonly db = new PGlite();
  private readonly client = { query: async<T>(sql: string, args?: unknown[]) => (await this.db.query<T>(sql, args)).rows };
  readonly repo = new HumanDecisionRepository(this.client);
  readonly pending = new PendingDecisionRepository(this.client);

  async setup() {
    await this.db.exec(`CREATE TABLE human_decisions (
      id text PRIMARY KEY, session_id text NOT NULL, status text NOT NULL, record jsonb NOT NULL, updated_at timestamptz DEFAULT NOW()
    )`);
  }

  find(id: string) { return this.pending.findById(id) }
  async requestPublishBatch(id: string, batch: PublishBatch): Promise<DecisionRecord> {
    const now = Date.now();
    await this.repo.insertPublishBatch({
      id, conversationId: id, channel: 'sulla-desktop', kind: 'approval', status: 'pending',
      createdAt: now, expiresAt: now + 60_000, title: 'Publish?', payload: { publishBatch: batch },
    }, 'session');
    return (await this.find(id))!;
  }

  async expirePublishBatch(id: string, now: number) {
    await this.repo.expirePublishBatch(id, now);
  }

  async recordPublishBatchItem(...args: Parameters<HumanDecisionRepository['updatePublishBatchItem']>) {
    await this.repo.updatePublishBatchItem(...args);
  }

  async settle(id: string, status: 'approved' | 'denied', answeredBy: NonNullable<DecisionRecord['answeredBy']> = { kind: 'human' }) {
    const row = (await this.find(id))!;
    expect(await this.repo.settleDurablePublish(id, status, { ...row, status, answeredBy }, Date.now())).toBe(true);
  }
}

const decide = new DecideFixture();
let files: FilesFixture;
let batches: FilesPublishBatch;
beforeAll(async() => { await decide.setup() });
beforeEach(async() => {
  await decide.db.exec('TRUNCATE human_decisions');
  files = new FilesFixture();
  batches = new FilesPublishBatch(decide, files);
});
afterAll(async() => { await decide.db.close() });

it.each(['denied', 'expired'] as const)('creates one new pending generation after %s without changing the original', async(status) => {
  // risk: consent — terminal approval history is immutable, and simultaneous re-requests must share one fresh card.
  const otherWindow = new FilesPublishBatch(decide, files);
  const first = await batches.request([item]);
  expect(await otherWindow.request([item])).toEqual(first);
  if (status === 'denied') await decide.settle(first.decisionId, status);
  else await decide.db.query(`UPDATE human_decisions SET record = jsonb_set(record, '{expiresAt}', '0') WHERE id = $1`, [first.decisionId]);

  const [next, duplicate] = await Promise.all([batches.request([item]), otherWindow.request([item])]);
  expect(next).toEqual(duplicate);
  expect(next.status).toBe('pending');
  expect(next.decisionId).not.toBe(first.decisionId);
  expect((await decide.find(first.decisionId))?.status).toBe(status);
  expect(await batches.request([item])).toEqual(next);
  expect((await decide.db.query('SELECT id FROM human_decisions')).rows).toHaveLength(2);
});

it('revalidates access after denial rather than opening a new unauthorized approval', async() => {
  // risk: RBAC — owning a historical card does not grant permission to create the next one.
  const first = await batches.request([item]);
  await decide.settle(first.decisionId, 'denied');
  files.role = 'read';
  await expect(batches.request([item])).rejects.toThrow('no longer have permission');
  expect((await decide.db.query('SELECT id FROM human_decisions')).rows).toHaveLength(1);
});

it.each([false, true])('queues a single explicit Retry behind replay (draft changed: %s)', async(changed) => {
  // risk: irreversible side effects — an ancestor-approved batch must apply, and retries must preserve exact-version checks.
  const { decisionId } = await batches.request([item]);
  await expect(batches.apply(decisionId, true)).rejects.toThrow('approved');
  await decide.settle(decisionId, 'approved', { kind: 'agent', threadId: 'manager-thread', agentId: 'manager' });
  await expect(decide.pending.publishApprovalsToApply(10)).resolves.toEqual([
    expect.objectContaining({ id: decisionId, answeredBy: { kind: 'agent', threadId: 'manager-thread', agentId: 'manager' } }),
  ]);
  const ordinary = batches.apply(decisionId);
  await files.started.promise;
  const retry = batches.apply(decisionId, true);
  const duplicate = batches.apply(decisionId, true);
  if (changed) files.draft = receipt;
  expect(files.posts).toHaveLength(1);
  files.release.resolve();
  await Promise.all([ordinary, retry, duplicate]);

  const post = `/v1/files/${ item.fileId }/versions/${ item.versionId }/publish-request`;
  expect(files.posts).toEqual(changed ? [post] : [post, post]);
  expect((await decide.find(decisionId))?.payload?.publishBatch?.results[item.fileId]).toMatchObject(
    changed ? { state: 'failed', retryable: false } : { state: 'published' },
  );
  if (!changed) {
    expect(await decide.repo.updatePublishBatchItem(decisionId, item.fileId, { state: 'failed', error: 'late', retryable: true })).toBeUndefined();
  }
});
