// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { transaction } = vi.hoisted(() => ({
  transaction: vi.fn(async(action: (client: unknown) => Promise<unknown>) => action({ query: vi.fn() })),
}));

vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { transaction } }));

import { WorkflowExecutionModel } from '@pkg/agent/database/models/WorkflowExecutionModel';
import { WorkflowAdmissionRepository } from '@pkg/agent/database/repositories/WorkflowAdmissionRepository';
import { InProcessWorkflowAdmission } from '@pkg/agent/services/InProcessWorkflowAdmission';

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

describe('in-process machine queue fairness', () => {
  afterEach(() => vi.restoreAllMocks());

  // Story: Jonathon's in-process starts yield to older persistent queue rows while the workflow manager is healthy, but never hang behind manager-owned work when it is down
  // Asked: 2026-12-10 · Source: epic brief W6 + Opus review finding
  // Catches: a healthy-manager start jumping the FIFO, or an unhealthy-manager start waiting forever for a manager-only promotion
  it.each([
    { managerHealthy: true, olderQueuedResults: [true, false], expectedQueueChecks: 2, expectedTransactions: 2 },
    { managerHealthy: false, olderQueuedResults: [true], expectedQueueChecks: 0, expectedTransactions: 1 },
  ])('admits correctly when manager healthy=$managerHealthy', async({ managerHealthy, olderQueuedResults, expectedQueueChecks, expectedTransactions }) => {
    transaction.mockClear();
    vi.spyOn(InProcessWorkflowAdmission.prototype, 'waitForSlot').mockImplementation(async tryAdmit => {
      while (!await tryAdmit()) { /* deterministic: no real polling delay */ }
    });
    vi.spyOn(WorkflowAdmissionRepository.prototype, 'lockWorkflow').mockResolvedValue();
    vi.spyOn(WorkflowAdmissionRepository.prototype, 'activeExecutionIds').mockResolvedValue([]);
    vi.spyOn(WorkflowAdmissionRepository.prototype, 'lockMachine').mockResolvedValue();
    vi.spyOn(WorkflowAdmissionRepository.prototype, 'readMachineCap').mockResolvedValue(1);
    vi.spyOn(WorkflowAdmissionRepository.prototype, 'countRunningTopLevelDesktop').mockResolvedValue(0);
    vi.spyOn(WorkflowAdmissionRepository.prototype, 'databaseNow').mockResolvedValue(new Date('2026-12-10T00:00:00Z'));
    const hasOlder = vi.spyOn(WorkflowAdmissionRepository.prototype, 'hasOlderQueuedTopLevelDesktop');
    for (const result of olderQueuedResults) hasOlder.mockResolvedValueOnce(result);
    const markRunning = vi.spyOn(WorkflowExecutionModel, 'markRunning').mockResolvedValue();

    await WorkflowExecutionModel.admit({
      executionId: 'new-execution', workflowId: 'workflow-1', workflowName: 'Workflow', workflowSlug: 'workflow',
    }, { maxConcurrentRuns: 2, managerHealthProbe: async() => managerHealthy });

    expect(hasOlder).toHaveBeenCalledTimes(expectedQueueChecks);
    expect(transaction).toHaveBeenCalledTimes(expectedTransactions);
    expect(markRunning).toHaveBeenCalledOnce();
  });
});
