// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ThreadAgentActivitySnapshotScheduler } from '@pkg/pages/chat/composables/ThreadAgentActivitySnapshotScheduler';
import type { AgentStateRow, AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';

function row(key: string, rootThreadId: string, state: AgentStateRow['state']): AgentStateRow {
  const [jobId, rawTaskIndex] = key.split(':');
  return {
    key, jobId, taskIndex: Number(rawTaskIndex), parentJobId: null, parentTaskIndex: null,
    rootThreadId, threadId: null, depth: 0, agentId: 'codex-sol-worker', label: key,
    visibility: 'hidden', state, stateReason: null, killedByHuman: false, waitingOnChildren: 0,
    startedAt: '2026-11-23T17:00:00.000Z', endedAt: null, lastActivityAt: '2026-11-23T17:00:00.000Z',
    actionCount: 0, lastCheckinAt: null, lastCheckinSummary: null, canMessage: true, canStop: true, canOpen: true,
  };
}

const snapshot = (version: number, rows: AgentStateRow[]): AgentStateSnapshot => ({
  version, generatedAt: '2026-11-23T17:02:00.000Z', rows,
});

afterEach(() => vi.useRealTimers());

describe('ThreadAgentActivitySnapshotScheduler', () => {
  it('publishes local non-working changes immediately while another chat is working', () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    const local = row('local:0', 'local-chat', 'parked');
    const elsewhere = row('elsewhere:0', 'elsewhere-chat', 'working');
    const initial = snapshot(1, [local, elsewhere]);
    const published: AgentStateSnapshot[] = [];
    const scheduler = new ThreadAgentActivitySnapshotScheduler(initial, {
      publish: value => published.push(value),
    }, () => now);

    scheduler.observe(initial, 'local-chat');
    expect(published).toHaveLength(1);

    now += 50;
    const changedLocal = { ...local, lastActivityAt: '2026-11-23T17:02:01.000Z', lastCheckinSummary: 'Local status changed' };
    const changed = snapshot(2, [changedLocal, elsewhere]);
    scheduler.observe(changed, 'local-chat');

    expect(published).toHaveLength(2);
    expect(published[1]).toBe(changed);
    scheduler.dispose();
  });
});
