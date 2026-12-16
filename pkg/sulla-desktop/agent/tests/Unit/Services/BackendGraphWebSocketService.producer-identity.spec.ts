// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'codex' }),
}));
vi.mock('../../../services/AgentExecutionReadiness', () => ({
  waitForAutomaticAgentExecution: vi.fn(async() => undefined),
  executionAbort: () => Object.assign(new Error('Agent execution interrupted'), { name: 'AbortError' }),
  agentExecutionReadiness: {},
}));

afterEach(() => vi.restoreAllMocks());

describe('worker runtime-restart input identity', () => {
  it('resumes a still-running task with its original persisted inputProducerId', async() => {
    // risk: a reply persisted before returnedAt must retain the original output key when recovery resumes the task.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const { agentJobProvider } = await import('../../../app/Providers/AgentJobServiceProvider');
    const task: any = {
      agentId: 'worker', label: 'worker', prompt: 'continue task', status: 'running', threadId: 'worker-thread',
      generation: 4, inputProducerId: 'agent-task:job-worker-resume:0:4',
    };
    const job: any = { jobId: 'job-worker-resume', status: 'running', tasks: [task], parentChannel: 'parent' };
    vi.spyOn(agentJobProvider.service, 'getJob').mockResolvedValue(job);
    vi.spyOn(agentJobProvider.service, 'ensureTaskAbortSignal').mockReturnValue(new AbortController().signal);

    const service = Object.create(BackendGraphWebSocketService.prototype) as any;
    service.recoveryAbort = new AbortController();
    service.dispatchedRuns = new Set<Promise<unknown>>();
    service.activeAborts = new Map();
    service.restartResumeCheckin = vi.fn(async() => null);
    service.dispatchToAgent = vi.fn(async() => 'accepted');

    await expect(service.resumeInterruptedTask(job, 0)).resolves.toBe('accepted');

    expect(service.dispatchToAgent).toHaveBeenCalledOnce();
    expect(service.dispatchToAgent.mock.calls[0][7]).toMatchObject({
      source: 'runtime_restart_recovery', inputProducerId: task.inputProducerId,
      delegatedJobId: job.jobId, delegatedTaskIndex: 0, generation: 4,
    });
  });
});
