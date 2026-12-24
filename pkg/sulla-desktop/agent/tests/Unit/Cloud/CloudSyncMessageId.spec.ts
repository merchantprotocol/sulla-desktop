// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { DeltaValidator } from '@pkg/main/cloud/conversationSync/deltaValidation';
import { CloudSyncMessageId } from '@pkg/shared/CloudSyncMessageId';

const TAB_PREFIX = 't_mxnitcif_huthnu:';
const validator = new DeltaValidator();

function expectCloudValid(id: string): void {
  expect(id.length).toBeLessThanOrEqual(CloudSyncMessageId.MAX_BASE_ID_LENGTH);
  expect(validator.check({
    id,
    cursor:    1,
    role:      'assistant',
    createdAt: '2026-12-19T12:00:00.000Z',
  })).toMatchObject({ ok: true });
  expect(validator.check({
    id:        `${ TAB_PREFIX }${ id }`,
    cursor:    1,
    role:      'assistant',
    createdAt: '2026-12-19T12:00:00.000Z',
  })).toMatchObject({ ok: true });
}

describe('CloudSyncMessageId', () => {
  it('mints Cloud-sync-safe deterministic IDs for ws events including long producer tuples', () => {
    const assistantId = CloudSyncMessageId.wsEventId('assistant_message', [
      'account-manager',
      'thread_1796358064670_h9tvve',
      'evt_1797016816843_abcdef#0',
    ]);
    const producerA = CloudSyncMessageId.wsEventId('streaming', [
      'producer',
      'account-manager',
      'thread_1796358064670_h9tvve',
      'reply_1797016816843_very_long_reply_identifier_1234567890',
      'run_1797016816843_very_long_run_identifier_1234567890',
      1,
      'stream_1797016816843_very_long_stream_identifier_1234567890',
      0,
    ]);
    const producerB = CloudSyncMessageId.wsEventId('streaming', [
      'producer',
      'account-manager',
      'thread_1796358064670_h9tvve',
      'reply_1797016816843_very_long_reply_identifier_1234567890',
      'run_1797016816843_very_long_run_identifier_1234567890',
      1,
      'stream_1797016816843_very_long_stream_identifier_1234567890',
      1,
    ]);
    const workflowNodeId = CloudSyncMessageId.wsEventId('workflow_node_foo#bar/baz', ['agent', 'thread', 'evt']);
    const emptyKindId = CloudSyncMessageId.wsEventId('###///   ', ['agent', 'thread', 'evt']);

    for (const id of [assistantId, producerA, producerB, workflowNodeId, emptyKindId]) {
      expectCloudValid(id);
    }
    expect(assistantId.startsWith('ws_assistant_message_')).toBe(true);
    expect(producerA.startsWith('ws_streaming_')).toBe(true);
    expect(emptyKindId.startsWith('ws_event_')).toBe(true);
    expect(producerA).not.toBe(producerB);
    expect(producerA).toBe(CloudSyncMessageId.wsEventId('streaming', [
      'producer',
      'account-manager',
      'thread_1796358064670_h9tvve',
      'reply_1797016816843_very_long_reply_identifier_1234567890',
      'run_1797016816843_very_long_run_identifier_1234567890',
      1,
      'stream_1797016816843_very_long_stream_identifier_1234567890',
      0,
    ]));
  });

  it('preserves valid agent-tab-snapshot IDs and sanitizes disallowed or oversized contract IDs', () => {
    expect(CloudSyncMessageId.agentTabSnapshotId('contract-1', 0)).toBe('agent-tab-snapshot-contract-1-0');

    const hashZero = CloudSyncMessageId.agentTabSnapshotId('contract_1797016816843_abcdef#0', 0);
    const hashOne = CloudSyncMessageId.agentTabSnapshotId('contract_1797016816843_abcdef#1', 0);
    const oversized = CloudSyncMessageId.agentTabSnapshotId('c'.repeat(240), 12);

    expectCloudValid(hashZero);
    expectCloudValid(hashOne);
    expectCloudValid(oversized);
    expect(hashZero).not.toBe(hashOne);
  });
});
