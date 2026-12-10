import '../../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { transaction } = vi.hoisted(() => ({
  transaction: vi.fn(async(action: (client: unknown) => Promise<unknown>) => action({ query: vi.fn() })),
}));

vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { transaction } }));

import { WorkflowExecutionModel } from '@pkg/agent/database/models/WorkflowExecutionModel';
import { WorkflowAdmissionRepository } from '@pkg/agent/database/repositories/WorkflowAdmissionRepository';

describe('in-process per-workflow concurrency policy', () => {
  afterEach(() => vi.restoreAllMocks());

  // Story: Jonathon's per-workflow maxConcurrentRuns still rejects excess starts, including starts behind that workflow's queued rows
  // Asked: 2026-12-10 · Source: epic brief W7
  // Catches: in-process admission ignoring a queued execution and exceeding a workflow's own concurrency policy
  it('rejects when a queued execution already consumes the workflow concurrency allowance', async() => {
    vi.spyOn(WorkflowAdmissionRepository.prototype, 'lockWorkflow').mockResolvedValue();
    vi.spyOn(WorkflowAdmissionRepository.prototype, 'activeExecutionIds').mockResolvedValue(['queued-execution']);
    const markRunning = vi.spyOn(WorkflowExecutionModel, 'markRunning').mockResolvedValue();

    await expect(WorkflowExecutionModel.admit({
      executionId: 'new-execution', workflowId: 'workflow-1', workflowName: 'Workflow', workflowSlug: 'workflow',
    }, { maxConcurrentRuns: 1 })).rejects.toThrow('queued-execution');

    expect(markRunning).not.toHaveBeenCalled();
  });
});
