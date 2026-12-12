// SPDX-License-Identifier: GPL-2.0-or-later
import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  CompletedTurnProofRepository,
  InertCompletedTurnProofRepository,
} from '../../pkg/sulla-desktop/agent/memory/completedTurnProof';
import type {
  CompletedTurnProofIdentity,
  CompletedTurnProofReceipt,
  CompletedTurnProofSnapshot,
} from '../../pkg/sulla-desktop/agent/memory/completedTurnProof';

const attempt: CompletedTurnProofIdentity = {
  threadId: 'synthetic-thread', turnId: 'synthetic-turn', runId: 'synthetic-run',
  attempt: 2, streamId: 'synthetic-stream',
};
const receipt: CompletedTurnProofReceipt = {
  ...attempt, outcome: 'completed_success', receiptId: 'receipt-1',
  replyMessageId: 'reply-1', replyRevision: 'reply-r2', replySha256: '1'.repeat(64),
  sourceId: 'source-1', sourceRevision: 'source-r1', sourceManifestSha256: '2'.repeat(64),
  evidenceManifestSha256: '3'.repeat(64), authorityRef: 'grant-1', grantVersion: '7',
  committedAt: '2026-12-12T01:00:00.000Z',
};
const snapshot: CompletedTurnProofSnapshot = {
  receipts: [receipt],
  finalReplies: [{ ...attempt, messageId: 'reply-1', revision: 'reply-r2', sha256: '1'.repeat(64) }],
  sources: [{
    ...attempt, sourceId: 'source-1', revision: 'source-r1',
    manifestSha256: '2'.repeat(64), evidenceManifestSha256: '3'.repeat(64),
  }],
  authorizations: [{ authorityRef: 'grant-1', grantVersion: '7' }],
};

test('accepts only an exact independently matched committed attempt', async () => {
  const repository = new CompletedTurnProofRepository({
    async readSnapshotForAttempt(key) {
      deepStrictEqual(key, attempt);
      ok(Object.isFrozen(key));
      return snapshot;
    },
  });
  const result = await repository.resolve(attempt);
  ok(result.ok);
  deepStrictEqual(result.proof.receipt, receipt);
  ok(Object.isFrozen(result.proof.receipt));
});

const cases: ReadonlyArray<[string, Partial<CompletedTurnProofSnapshot>, string]> = [
  ['a final reply without a receipt', { receipts: [] }, 'receipt_missing'],
  ['duplicate receipts', { receipts: [receipt, receipt] }, 'receipt_ambiguous'],
  ['a failed outcome', { receipts: [{ ...receipt, outcome: 'aborted' }] }, 'receipt_invalid'],
  ['a receipt for an earlier retry', { receipts: [{ ...receipt, attempt: 1 }] }, 'receipt_invalid'],
  ['a receipt for a different run', { receipts: [{ ...receipt, runId: 'other-run' }] }, 'receipt_invalid'],
  ['a receipt without durable bindings', { finalReplies: [], sources: [], authorizations: [] }, 'binding_unverified'],
  ['a replaced reply', { finalReplies: [{ ...snapshot.finalReplies[0], messageId: 'other-reply' }] }, 'binding_unverified'],
  ['a changed reply revision', { finalReplies: [{ ...snapshot.finalReplies[0], revision: 'reply-r3' }] }, 'binding_unverified'],
  ['a changed reply body at the same revision', { finalReplies: [{ ...snapshot.finalReplies[0], sha256: 'a'.repeat(64) }] }, 'binding_unverified'],
  ['a reply from another stream', { finalReplies: [{ ...snapshot.finalReplies[0], streamId: 'other-stream' }] }, 'binding_unverified'],
  ['a revoked source', { sources: [] }, 'binding_unverified'],
  ['a changed source revision', { sources: [{ ...snapshot.sources[0], revision: 'source-r2' }] }, 'binding_unverified'],
  ['a source from another thread', { sources: [{ ...snapshot.sources[0], threadId: 'other-thread' }] }, 'binding_unverified'],
  ['a changed source manifest', { sources: [{ ...snapshot.sources[0], manifestSha256: 'c'.repeat(64) }] }, 'binding_unverified'],
  ['a changed evidence manifest', { sources: [{ ...snapshot.sources[0], evidenceManifestSha256: 'b'.repeat(64) }] }, 'binding_unverified'],
  ['a revoked grant despite a stored reference', { authorizations: [] }, 'binding_unverified'],
  ['a stale grant version', { authorizations: [{ authorityRef: 'grant-1', grantVersion: '8' }] }, 'binding_unverified'],
  ['a different scope grant at the same version', { authorizations: [{ authorityRef: 'grant-2', grantVersion: '7' }] }, 'binding_unverified'],
  ['ambiguous current grants', { authorizations: [...snapshot.authorizations, ...snapshot.authorizations] }, 'binding_unverified'],
];
for (const [label, overrides, code] of cases) {
  test(`rejects ${label}`, async () => {
    const repository = new CompletedTurnProofRepository({
      async readSnapshotForAttempt() { return { ...snapshot, ...overrides }; },
    });
    deepStrictEqual(await repository.resolve(attempt), { ok: false, code });
  });
}

test('invalid, aborted and unavailable lookups fail closed', async () => {
  let reads = 0;
  const repository = new CompletedTurnProofRepository({
    async readSnapshotForAttempt() { reads++; throw new Error('synthetic outage'); },
  });
  deepStrictEqual(await repository.resolve({ ...attempt, attempt: -1 }), { ok: false, code: 'invalid_identity' });
  deepStrictEqual(await repository.resolve(attempt, AbortSignal.abort()), { ok: false, code: 'aborted' });
  equal(reads, 0);
  deepStrictEqual(await repository.resolve(attempt), { ok: false, code: 'receipt_unavailable' });
  equal(reads, 1);
});

test('cancellation during the snapshot read does not issue proof', async () => {
  const abort = new AbortController();
  const repository = new CompletedTurnProofRepository({
    async readSnapshotForAttempt() { abort.abort(); return snapshot; },
  });
  deepStrictEqual(await repository.resolve(attempt, abort.signal), { ok: false, code: 'aborted' });
});

test('the inert adapter always refuses proof', async () => {
  deepStrictEqual(await new InertCompletedTurnProofRepository().resolve(attempt), { ok: false, code: 'not_configured' });
});
