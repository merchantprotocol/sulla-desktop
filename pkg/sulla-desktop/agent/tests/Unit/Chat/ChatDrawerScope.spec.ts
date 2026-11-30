/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import { AgentWorkTree } from '@pkg/pages/chat/messages/AgentWorkTree';
import { ThreadGoalProgress } from '@pkg/pages/chat/messages/ThreadGoalProgress';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';

function row(key: string, rootThreadId: string): AgentStateRow {
  return {
    key, jobId: key, taskIndex: 0, parentJobId: null, parentTaskIndex: null,
    rootThreadId, threadId: null, depth: 0, agentId: 'codex-sol-worker', label: key,
    visibility: 'hidden', state: 'working', stateReason: null, killedByHuman: false,
    waitingOnChildren: 0, startedAt: '2026-11-30T00:00:00.000Z', endedAt: null,
    lastActivityAt: '2026-11-30T00:00:01.000Z', lastCheckinAt: null,
    lastCheckinSummary: null, canMessage: true, canStop: true, canOpen: true,
  } as AgentStateRow;
}

describe('chat drawer agent and results data scope', () => {
  it('includes only the active chat thread when projecting lanes and workstreams', () => {
    // risk: tenant/thread isolation — another chat’s agents and results must never appear in this drawer.
    const rows = [row('a:0', 'thread-a'), row('b:0', 'thread-b')];

    expect(AgentWorkTree.build(rows, 'thread-a').flatMap(group => group.nodes.map(node => node.row.key)))
      .toEqual(['a:0']);
    expect(ThreadGoalProgress.scope('thread-a', rows, []).map(agent => agent.key)).toEqual(['a:0']);
  });
});
