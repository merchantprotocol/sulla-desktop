// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import { TeamsEditSession } from './TeamsEditSession.ts';

class VersionedFiles {
  live = new Map([['lead', { enabled: false, canCall: ['old'] }], ['worker', { enabled: false }]]);
  drafts = new Map();
  writes = [];
  requests = [];
  blocked = new Set();
  loseApproval = false;

  head(slug) {
    return { publishedVersionId: 'live', expectedVersionId: this.drafts.get(slug)?.versionId ?? 'live' };
  }

  async write(input) {
    this.writes.push(structuredClone(input));
    if (this.blocked.has(input.slug)) throw Error('Files unavailable');
    if (this.head(input.slug).expectedVersionId !== input.head.expectedVersionId) {
      return { status: 'failed', message: 'Draft changed; refresh.', retryable: false };
    }
    const versionId = `draft-${this.writes.length}`;
    this.drafts.set(input.slug, { ...this.live.get(input.slug), ...input.changes, versionId });
    return { status: 'draft', fileId: input.slug, versionId };
  }

  async request(pairs) {
    this.requests.push(pairs);
    if (this.loseApproval) throw Error('Response lost');
    return { decisionId: 'one-card', status: 'pending' };
  }

  session(prefix) {
    let i = 0;
    return new TeamsEditSession(this, () => `${prefix}-${++i}`);
  }
}

test('T7: stages and discards locally; only confirmed exact versions go to one Decide request', async () => {
  // risk: changing live delegation without approval
  const files = new VersionedFiles(), session = files.session('editor');
  session.stage('lead', files.head('lead'), { enabled: true });
  session.stage('lead', files.head('lead'), { canCall: ['worker'] });
  assert.equal(session.count, 1);
  assert.deepEqual(session.changes('lead'), { enabled: true, canCall: ['worker'] });
  session.discard();
  assert.equal(session.count, 0);
  assert.equal(session.changes('lead'), undefined);
  assert.deepEqual(files.writes, []);
  assert.deepEqual(files.requests, []);

  session.stage('lead', files.head('lead'), { canCall: ['worker'] });
  session.stage('worker', files.head('worker'), { enabled: true });
  await session.requestPublish();
  assert.deepEqual(files.requests, [[{ fileId: 'lead', versionId: 'draft-1' }, { fileId: 'worker', versionId: 'draft-2' }]]);
  assert.equal(session.approval.decisionId, 'one-card');
  assert.deepEqual(files.live.get('lead').canCall, ['old']);
  assert.equal(files.live.get('worker').enabled, false);
});

test('B1: a concurrent repeat click does not write or request twice', async () => {
  // risk: duplicate approval side effects
  const files = new VersionedFiles(), session = files.session('editor');
  session.stage('lead', files.head('lead'), { enabled: true });
  await Promise.all([session.requestPublish(), session.requestPublish()]);
  assert.equal(files.writes.length, 1);
  assert.equal(files.requests.length, 1);
});

test('T7: partial write failures are explicit; Retry preserves input and confirmed receipts', async () => {
  // risk: silent loss of intended edits or replay of confirmed writes
  const files = new VersionedFiles(), session = files.session('editor');
  session.stage('lead', files.head('lead'), { enabled: true });
  session.stage('worker', files.head('worker'), { enabled: true });
  files.blocked.add('worker');
  await session.requestPublish();
  assert.equal(files.requests.length, 0);
  assert.equal(session.writtenCount, 1);
  assert.equal(session.attempts[1].failure.retryable, true);
  assert.equal(session.discard(), false);
  files.blocked.clear();
  files.loseApproval = true;
  await session.requestPublish();
  assert.deepEqual(files.writes[2], files.writes[1]);
  assert.equal(session.writtenCount, 2);
  assert.notEqual(session.approvalError, '');
  files.loseApproval = false;
  await session.requestPublish();
  assert.equal(files.writes.length, 3);
  assert.deepEqual(files.requests[0], files.requests[1]);
  assert.equal(session.count, 0);
});

test('B2/B4: refresh retains the original CAS head and cannot overwrite a concurrent draft', async () => {
  // risk: lost updates across concurrent editors or accidental rebase on refresh
  const files = new VersionedFiles(), left = files.session('left'), right = files.session('right');
  left.stage('lead', files.head('lead'), { canCall: ['worker'] });
  right.stage('lead', files.head('lead'), { enabled: true });
  await left.requestPublish();
  // Right reloads the directory and stages another local change; the old CAS head stays pinned.
  right.stage('lead', files.head('lead'), { model: { provider: 'codex', model: 'gpt-6.2-sol' } });
  await right.requestPublish();
  assert.equal(right.canRetry, false);
  assert.equal(right.attempts[0].input.head.expectedVersionId, 'live');
  assert.equal(files.requests.length, 1);
  assert.deepEqual(files.drafts.get('lead').canCall, ['worker']);
  assert.equal(right.clearLocalAttempt(), true);
  assert.equal(files.drafts.get('lead').versionId, 'draft-1');
});
