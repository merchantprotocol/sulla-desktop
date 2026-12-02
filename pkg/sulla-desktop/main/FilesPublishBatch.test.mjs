// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

import { FilesPublishBatch } from './FilesPublishBatch.ts';

const hook = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === './LifecycleHttpError.js' ? './LifecycleHttpError.ts' : specifier, context);
  },
});
const { DocumentPublicationService } = await import('../../../services/sulla-files/src/Services/DocumentPublicationService.ts');
hook.deregister();

const uuid = n => `00000000-0000-0000-0000-${ String(n).padStart(12, '0') }`;
const A = { fileId: uuid(1), versionId: uuid(101) };
const B = { fileId: uuid(2), versionId: uuid(102) };
const C = { fileId: uuid(3), versionId: uuid(103) };
const HUMAN = { kind: 'capability', userId: 'owner' };
const response = (status, data, headers = {}) => ({ ok: status < 300, status, headers: new Headers(headers), json: async() => data });

class DecisionDatabase {
  records = new Map();
  async find(id) { return structuredClone(this.records.get(id)) }
  async requestPublishBatch(id, batch) {
    if (!this.records.has(id)) this.records.set(id, { id, status: 'pending', payload: { publishBatch: structuredClone(batch) } });
    return this.find(id);
  }
  decide(id, status, actor = 'human') {
    Object.assign(this.records.get(id), { status, answeredBy: { kind: actor } });
  }
  async recordPublishBatchItem(id, fileId, result) {
    const results = this.records.get(id).payload.publishBatch.results;
    if (results[fileId]?.state !== 'published') results[fileId] = result;
  }
}

class FileDatabase {
  files = new Map([A, B, C].map((item, index) => [item.fileId, {
    id: item.fileId, path: `Use Cases/agents/test-${ index }/agent.json`, published_version_id: null,
    draft_version_id: item.versionId, access: { role: 'manage' },
  }]));
  requests = new Map();
  applied = [];
  posts = [];
  authority = 'owner';
  supportsReview = true;
  offline = new Set();
  loseResponse = new Set();
  replaceWhileApproving = new Set();
  next = 200;
  tail = Promise.resolve();
  service = new DocumentPublicationService(this, this);
  async currentAuthorityId() { return this.authority }
  async run(_name, work) {
    const task = this.tail.then(() => work(undefined));
    this.tail = task.catch(() => undefined);
    return task;
  }
  async lockPublishRequest(_client, id) { return this.requests.get(id) }
  async lockFile(_client, id) { return this.files.get(id) }
  async retentionActive() { return false }
  async lockVersion(_client, id) { return { id, publication_status: 'draft' } }
  async maxMajor() { return 0 }
  async supersedePublished() {}
  async markVersionPublished(_client, versionId) { this.applied.push(versionId) }
  async markFilePublished(_client, fileId, versionId) {
    const file = this.files.get(fileId);
    file.published_version_id = versionId;
    file.draft_version_id = null;
    return file;
  }
  async journalFile() {}
  async decidePublishRequest(_client, id, status) {
    const request = this.requests.get(id);
    request.status = status;
    return request;
  }

  async request(path, init, options) {
    const url = new URL(path, 'https://files.example');
    const [, , , id, , versionId] = url.pathname.split('/');
    if (id === 'publish-requests' && !init) {
      const fileId = url.searchParams.get('fileId');
      return response(200, { requests: [...this.requests.values()].filter(req => req.file_id === fileId && req.status === 'approved') });
    }
    if (!init) return response(200, structuredClone(this.files.get(id)));
    assert.equal(init.method, 'POST');
    if (url.pathname.endsWith('/publish-request')) {
      assert.equal(options.authority.kind, 'agent');
      let req = [...this.requests.values()].find(candidate => candidate.file_id === id && candidate.version_id === versionId && candidate.status === 'pending');
      if (!req) {
        req = { id: uuid(this.next++), file_id: id, version_id: versionId, status: 'pending', path: this.files.get(id).path };
        this.requests.set(req.id, req);
      }
      return response(202, req, this.supportsReview ? { 'x-sulla-publish-review': 'locked-v1' } : {});
    }
    assert.equal(options, undefined);
    const reqId = url.pathname.split('/').at(-2);
    const req = this.requests.get(reqId);
    this.posts.push(req.version_id);
    if (this.offline.has(req.file_id)) return response(503);
    if (this.replaceWhileApproving.has(req.file_id)) this.files.get(req.file_id).draft_version_id = uuid(300);
    try {
      const result = await this.service.decide(reqId, 'approve', HUMAN, null, undefined, { expected: JSON.parse(init.body).expectedReview });
      if (this.loseResponse.delete(req.file_id)) throw new Error('Connection dropped after commit');
      return response(200, result);
    } catch (error) {
      if (!error.status) throw error;
      return response(error.status);
    }
  }
}

test('risk: duplicate approvals — opposite ordering in two windows gives one stored decision', async() => {
  const db = new DecisionDatabase(), files = new FileDatabase();
  const left = new FilesPublishBatch(db, files), right = new FilesPublishBatch(db, files);
  const [first, second] = await Promise.all([left.request([A, B]), right.request([B, A, A])]);
  assert.deepEqual(first, second);
  assert.equal(db.records.size, 1);
  assert.deepEqual((await db.find(first.decisionId)).payload.publishBatch.items.map(item => item.fileId), [A.fileId, B.fileId]);
  assert.equal(files.requests.size, 0);
});

test('risk: consent — denial, nonhuman approval and a switched account cannot publish', async() => {
  const db = new DecisionDatabase(), files = new FileDatabase(), flow = new FilesPublishBatch(db, files);
  const { decisionId } = await flow.request([A]);
  db.decide(decisionId, 'denied');
  await flow.apply(decisionId);
  await assert.rejects(flow.apply(decisionId, true), /human-approved/);
  db.decide(decisionId, 'approved', 'agent');
  await flow.apply(decisionId);
  db.decide(decisionId, 'approved');
  files.authority = 'different-account';
  await assert.rejects(flow.apply(decisionId, true), /Switch to the Files account/);
  assert.equal(files.requests.size, 0);
});

test('risk: data integrity — partial failure is precise; retry never reapplies successful or replaced versions', async() => {
  const db = new DecisionDatabase(), files = new FileDatabase(), flow = new FilesPublishBatch(db, files);
  const { decisionId } = await flow.request([A, B, C]);
  files.offline.add(B.fileId);
  files.replaceWhileApproving.add(C.fileId);
  db.decide(decisionId, 'approved');
  await flow.apply(decisionId);
  const first = (await db.find(decisionId)).payload.publishBatch.results;
  assert.deepEqual(first[A.fileId], { state: 'published' });
  assert.equal(first[B.fileId].retryable, true);
  assert.equal(first[C.fileId].state, 'failed');
  assert.equal(first[C.fileId].retryable, false);
  assert.deepEqual(files.applied, [A.versionId]);
  files.offline.clear();
  await flow.apply(decisionId, true);
  assert.deepEqual(files.posts, [A.versionId, B.versionId, C.versionId, B.versionId]);
  assert.deepEqual(files.applied, [A.versionId, B.versionId]);
  assert.equal((await db.find(decisionId)).payload.publishBatch.results[B.fileId].state, 'published');
});

test('risk: duplicate settlement — a lost response after actual commit reconciles from Files without reactivation', async() => {
  const db = new DecisionDatabase(), files = new FileDatabase(), flow = new FilesPublishBatch(db, files);
  const { decisionId } = await flow.request([A]);
  db.decide(decisionId, 'approved');
  files.loseResponse.add(A.fileId);
  await flow.apply(decisionId);
  assert.equal((await db.find(decisionId)).payload.publishBatch.results[A.fileId].state, 'failed');
  const restarted = new FilesPublishBatch(db, files);
  await Promise.all([restarted.apply(decisionId, true), flow.apply(decisionId, true)]);
  assert.deepEqual(files.posts, [A.versionId]);
  assert.deepEqual(files.applied, [A.versionId]);
  assert.deepEqual((await db.find(decisionId)).payload.publishBatch.results[A.fileId], { state: 'published' });
});

test('risk: authorization — refuses non-manifests and files without manage access before making a decision', async() => {
  const db = new DecisionDatabase(), files = new FileDatabase(), flow = new FilesPublishBatch(db, files);
  files.files.get(A.fileId).path = 'Use Cases/agents/test-0/PROMPT.md';
  files.files.get(B.fileId).access.role = 'edit';
  await assert.rejects(flow.request([A]), /Only live Teams agent manifests/);
  await assert.rejects(flow.request([B]), /permission/);
  assert.equal(db.records.size, 0);
});

test('risk: duplicate settlement — two appliers racing one human approval publish the reviewed version once', async() => {
  const db = new DecisionDatabase(), files = new FileDatabase();
  const left = new FilesPublishBatch(db, files), right = new FilesPublishBatch(db, files);
  const { decisionId } = await left.request([A]);
  db.decide(decisionId, 'approved');
  await Promise.all([left.apply(decisionId), right.apply(decisionId)]);
  assert.equal(files.posts.length, 2); // Both workers reached the Files transaction boundary.
  assert.deepEqual(files.applied, [A.versionId]);
  assert.deepEqual((await db.find(decisionId)).payload.publishBatch.results[A.fileId], { state: 'published' });
});

test('risk: consent — changing a transiently failed draft before Retry requires a new decision', async() => {
  const db = new DecisionDatabase(), files = new FileDatabase(), flow = new FilesPublishBatch(db, files);
  const { decisionId } = await flow.request([A]);
  db.decide(decisionId, 'approved');
  files.offline.add(A.fileId);
  await flow.apply(decisionId);
  assert.equal((await db.find(decisionId)).payload.publishBatch.results[A.fileId].retryable, true);
  const versionId = uuid(400);
  files.files.get(A.fileId).draft_version_id = versionId;
  files.offline.clear();
  await flow.apply(decisionId, true);
  assert.equal((await db.find(decisionId)).payload.publishBatch.results[A.fileId].retryable, false);
  assert.deepEqual(files.posts, [A.versionId]);
  assert.deepEqual(files.applied, []);
  const next = await flow.request([{ fileId: A.fileId, versionId }]);
  assert.notEqual(next.decisionId, decisionId);
  assert.equal(next.status, 'pending');
});

test('risk: consent — an older Files server cannot silently ignore the reviewed-version precondition', async() => {
  const db = new DecisionDatabase(), files = new FileDatabase(), flow = new FilesPublishBatch(db, files);
  files.supportsReview = false;
  const { decisionId } = await flow.request([A]);
  db.decide(decisionId, 'approved');
  await flow.apply(decisionId);
  assert.equal((await db.find(decisionId)).payload.publishBatch.results[A.fileId].retryable, true);
  assert.deepEqual(files.posts, []);
});
