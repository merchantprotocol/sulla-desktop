/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import { ThreadGoalProgress } from '@pkg/pages/chat/messages/ThreadGoalProgress';

const row = (jobId: string, rootThreadId: string, state = 'done'): any => ({
  key: `${ jobId }:0`, jobId, taskIndex: 0, rootThreadId, threadId: `agent-${ jobId }`,
  parentJobId: null, parentTaskIndex: null, label: jobId, state, endedAt: '2026-11-30T10:00:00Z',
});
const entry = (jobId: string, endedAt: number) => ({
  messageId: `message-${ jobId }`,
  item: {
    jobId, taskIndex: 0, label: jobId, status: 'completed' as const, purpose: 'other' as const,
    verdict: 'Done', tone: 'ok' as const, outcome: `${ jobId } returned`, report: `${ jobId } report`, endedAt,
  },
});

describe('ResultsPanel data', () => {
  it('scopes to the backend thread, omits work without a report, and orders newest reports first', () => {
    // risk: cross-chat leakage or stale ordering would show the wrong returned work to a user.
    const groups = ThreadGoalProgress.reportedResults('chat-a', [
      row('newer', 'chat-a'), row('older', 'chat-a'), row('active-no-report', 'chat-a', 'working'),
      row('foreign-chat-result', 'chat-b'),
    ], [entry('older', 100), entry('newer', 300)]);

    expect(groups.map(group => group.key)).toEqual(['newer:0', 'older:0']);
    expect(groups.every(group => group.steps.some(step => step.report))).toBe(true);
    expect(groups.flatMap(group => group.steps.map(step => step.key))).not.toContain('foreign-chat-result:0');
    expect(groups.flatMap(group => group.steps.map(step => step.key))).not.toContain('active-no-report:0');
  });
});
