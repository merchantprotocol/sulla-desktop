// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import { TeamsDraftWriteFlow } from '../../../main/TeamsDraftWriteFlow.ts';
import { TeamsEditOverlay } from './TeamsEditOverlay.ts';
import { TeamsEditSession } from './TeamsEditSession.ts';

class Fixture {
  agent = { slug: 'lead', name: 'Lead', enabled: false, canCall: ['one'], editVersionId: 'published-1', modelId: 'old' };
  snapshot = { agents: [this.agent], modelsByAgent: { lead: [
    { id: 'old', label: 'Old', provider: 'original', model: 'old' },
    { id: 'opaque', label: 'New', provider: 'router/main', model: 'team/model' },
  ] } };
  indexed = { slug: 'lead', status: 'production', source_kind: 'local', use_case_file_id: 'indexed-file', use_case_version_id: 'published-1' };
  permission = true;
  writes = [];
  approvals = [];
  main = new TeamsDraftWriteFlow(async slug => slug === this.indexed.slug ? this.indexed : null, async () => this.permission, {
    write: async input => {
      this.writes.push(input);
      return { status: 'draft', fileId: input.source.fileId, versionId: 'draft-1' };
    },
  }, error => { throw error });
  session = new TeamsEditSession({
    write: input => this.main.write(input),
    request: async pairs => {
      this.approvals.push(pairs);
      return { decisionId: 'one-card', status: 'pending' };
    },
  }, () => 'same-edit-key');
  overlay = new TeamsEditOverlay(this.session);

  stage(intent) { return this.overlay.stage(this.snapshot, intent) }
}

test('previews locally, then requests approval for the exact indexed draft once', async () => {
  // risk: premature activation, wrong provider/model, duplicate Decide card
  const f = new Fixture();
  f.stage({ kind: 'members', leadSlug: 'lead', memberSlugs: ['two', 'one'] });
  f.stage({ kind: 'enabled', agentSlug: 'lead', enabled: true });
  f.stage({ kind: 'model', agentSlug: 'lead', modelId: 'opaque' });
  const [preview] = f.overlay.preview(f.snapshot);
  assert.equal(preview.modelId, 'opaque');
  assert.equal(preview.enabled, false);
  assert.deepEqual(preview.canCall, ['two', 'one']);
  assert.deepEqual(f.agent.canCall, ['one']);
  assert.deepEqual(f.writes, []);
  await Promise.all([f.session.requestPublish(), f.session.requestPublish()]);
  assert.deepEqual(f.writes, [{
    source: { slug: 'lead', fileId: 'indexed-file', publishedVersionId: 'published-1' },
    expectedVersionId: 'published-1', idempotencyKey: 'same-edit-key',
    changes: { canCall: ['two', 'one'], enabled: true, model: { provider: 'router/main', model: 'team/model' } },
  }]);
  assert.deepEqual(f.approvals, [[{ fileId: 'indexed-file', versionId: 'draft-1' }]]);
  assert.equal(f.overlay.preview(f.snapshot)[0], f.agent);
});

test('reverting a staged field or discarding avoids writing unchanged values', async () => {
  // risk: publishing changes the user already withdrew
  const f = new Fixture();
  f.stage({ kind: 'model', agentSlug: 'lead', modelId: 'opaque' });
  f.stage({ kind: 'model', agentSlug: 'lead', modelId: 'old' });
  assert.equal(f.session.count, 0);
  f.stage({ kind: 'members', leadSlug: 'lead', memberSlugs: ['two'] });
  assert.equal(f.session.discard(), true);
  await f.session.requestPublish();
  assert.equal(f.overlay.preview(f.snapshot)[0], f.agent);
  assert.deepEqual(f.writes, []);
});

test('a stale publication in a second window or missing manage permission cannot write or create an approval', async () => {
  // risk: lost update and unauthorized Files mutation
  for (const prepare of [f => { f.indexed.use_case_version_id = 'published-2' }, f => { f.permission = false }]) {
    const f = new Fixture();
    f.stage({ kind: 'enabled', agentSlug: 'lead', enabled: true });
    prepare(f);
    await f.session.requestPublish();
    assert.equal(f.session.canRetry, false);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.approvals, []);
  }
});

test('main does not adopt an unrelated draft or let an empty roster widen delegation', async () => {
  // risk: approving someone else’s draft and broadening delegation
  const f = new Fixture();
  const input = {
    slug: 'lead', head: { publishedVersionId: 'published-1', expectedVersionId: 'published-1' },
    idempotencyKey: 'edit-key', changes: { enabled: true },
  };
  assert.equal((await f.main.write({ ...input, head: { ...input.head, expectedVersionId: 'other-draft' } })).status, 'failed');
  assert.equal((await f.main.write({ ...input, changes: { canCall: [] } })).status, 'failed');
  assert.deepEqual(f.writes, []);
});
