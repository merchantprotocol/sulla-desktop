// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import '../Support/TestHomeEnv';
import { prepareWorkerTurnPrompt, WorkerPromptBuilder, WorkerTurnPromptBuilder } from '../../tools/agents/workerMessaging';

describe('WorkerPromptBuilder', () => {
  it('injects the delegated job identity and Sulla-only waiting rules', () => {
    // risk: a worker waits with unsupported native controls and never reports its contract
    const prompt = new WorkerPromptBuilder().build({
      delegatedJobId: 'job-42', delegatedTaskIndex: 3, managerAgentId: 'coding-manager', managerThreadId: 'thread-7',
    });
    expect(prompt).toContain('Job: job-42 (task 3)');
    expect(prompt).toContain('Manager: coding-manager');
    expect(prompt).toContain('agents/return_result');
    expect(prompt).toContain('sulla agents/wait');
    expect(prompt).toMatch(/reason.*required/i);
    expect(prompt).not.toContain('reason optional');
    expect(prompt).toContain('[Message from orchestrator]');
    expect(prompt).toContain('report_progress blockers');
    expect(prompt).toContain("sulla agents/report_progress - <<'JSON'");
    expect(prompt).not.toContain('Promise');
  });

  it('includes tracked review-item obligations in the delegated worker prompt', async() => {
    // risk: a worker could return without acknowledging or closing manager review findings
    const { prompt } = await prepareWorkerTurnPrompt({ metadata: { isSubAgent: true } }, 'base prompt');
    expect(prompt).toContain('Tracked review items arrive with ids');
    expect(prompt).toContain('return_result is refused');
  });

  it('keeps a queued manager message pending until the prepared prompt crosses its model-call boundary', async() => {
    // risk: delivery status must not drop while a worker turn has not yet included the text in a model call.
    const rows = [{ id: 'job-message-1', jobId: 'job-1', taskIndex: 0, message: 'Use the second test path.', createdAt: 1 }];
    const queue = {
      pendingMessagesForThread: async(threadId: string) => threadId === 'worker-thread' ? rows.filter(row => !('deliveredAt' in row)) : [],
      markMessagesDelivered: async(ids: string[], threadId: string) => {
        if (threadId === 'worker-thread' && ids.includes('job-message-1')) (rows[0] as any).deliveredAt = 2;
      },
    };
    const prepared = await new WorkerTurnPromptBuilder(queue as any).build({
      metadata: { isSubAgent: true, threadId: 'worker-thread' }, messages: [],
    }, 'Continue the task');

    expect(prepared.prompt).toContain('Use the second test path.');
    expect(rows[0]).not.toHaveProperty('deliveredAt');
    await prepared.acknowledge();
    await prepared.acknowledge();
    expect(rows[0]).toHaveProperty('deliveredAt', 2);
  });
});
