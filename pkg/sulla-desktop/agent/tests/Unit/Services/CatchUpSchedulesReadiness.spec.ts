// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listByStatus: vi.fn(),
  findLatestByWorkflow: vi.fn(),
  findActiveByWorkflow: vi.fn(),
  executeRoutine: vi.fn(),
  managerIsHealthy: vi.fn(),
  managerRequest: vi.fn(),
  managerLogFallback: vi.fn(),
}));

vi.mock('@pkg/agent/database/models/WorkflowModel', () => ({
  WorkflowModel: { listByStatus: mocks.listByStatus },
}));

vi.mock('@pkg/agent/database/models/WorkflowExecutionModel', () => ({
  WorkflowExecutionModel: {
    findLatestByWorkflow: mocks.findLatestByWorkflow,
    findActiveByWorkflow: mocks.findActiveByWorkflow,
  },
}));

vi.mock('@pkg/main/sullaRoutineTemplateEvents', () => ({
  executeRoutine: mocks.executeRoutine,
}));

vi.mock('@pkg/agent/services/WorkflowManagerClient', () => ({
  WorkflowManagerClient: { SCHEDULE_CATCH_UP_TIMEOUT_MS: 45_000 },
  getWorkflowManagerClient: () => ({
    isHealthy: mocks.managerIsHealthy,
    request: mocks.managerRequest,
    logFallback: mocks.managerLogFallback,
  }),
}));

import { ScheduledDispatchReadinessError } from '../../../../../../packages/workflow-engine/src/ScheduledDispatchReadiness.js';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';
import { CatchUpSchedulesWorker, runCatchUpScan } from '@pkg/agent/tools/workflow/catch_up_schedules';

function makeScheduledWorkflow(id: string, name: string, command: string) {
  return {
    attributes: {
      id,
      name,
      enabled: true,
      definition: {
        nodes: [
          {
            id: `schedule-${ id }`,
            data: {
              category: 'trigger',
              subtype: 'schedule',
              config: { frequency: 'hourly', minute: 0, timezone: 'UTC' },
            },
          },
          {
            id: `exec-${ id }`,
            data: {
              category: 'action',
              subtype: 'tool',
              config: { toolName: 'meta/exec', defaults: { target: 'vm', command } },
            },
          },
        ],
        edges: [],
      },
    },
  };
}

describe('catch_up_schedules Files readiness gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T12:30:00.000Z'));
    mocks.findLatestByWorkflow.mockResolvedValue(null);
    mocks.findActiveByWorkflow.mockResolvedValue(null);
    mocks.executeRoutine.mockResolvedValue({ workflowId: 'wf', executionId: 'exec-1', queued: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Story: Jonathon's missed Files-dependent scheduled workflows defer cleanly without claiming a run when Files readiness times out, and readiness is checked at most once per scan while non-Files workflows still run
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: dispatching Files-dependent workflows before Files is ready, repeating full readiness waits per workflow, or blocking non-Files workflows on Files readiness
  it('defers Files-dependent workflows on timeout, checks readiness at most once per scan, and still dispatches non-Files workflows', async() => {
    mocks.listByStatus.mockResolvedValue([
      makeScheduledWorkflow('wf-files-1', 'Files Workflow 1', 'cat /mnt/sulla-files/input.txt'),
      makeScheduledWorkflow('wf-files-2', 'Files Workflow 2', 'ls /mnt/sulla/files/Projects'),
      makeScheduledWorkflow('wf-plain', 'Non-Files Workflow', 'echo hello'),
    ]);
    const waitUntilReady = vi.fn(async() => {
      throw new ScheduledDispatchReadinessError(30_000);
    });

    const result = await runCatchUpScan({}, { waitUntilReady } as any);

    expect(waitUntilReady).toHaveBeenCalledTimes(1);
    expect(result.missedCount).toBe(3);
    expect(result.dispatchedCount).toBe(1);
    expect(mocks.executeRoutine).toHaveBeenCalledTimes(1);
    expect(mocks.executeRoutine).toHaveBeenCalledWith(
      'wf-plain',
      expect.stringContaining('2026-12-19T12:00:00.000Z'),
    );
    expect(result.lines.filter(line => line.includes('dispatch deferred'))).toHaveLength(2);
  });

  // Story: Jonathon's non-Files scheduled workflows never wait on Files mount readiness
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: runCatchUpScan probing Files readiness even when no missed workflow touches the Files mount
  it('bypasses readiness completely when only non-Files workflows are missed', async() => {
    mocks.listByStatus.mockResolvedValue([
      makeScheduledWorkflow('wf-plain-only', 'Plain Workflow', 'printf ok'),
    ]);
    const waitUntilReady = vi.fn(async() => undefined);

    const result = await runCatchUpScan({}, { waitUntilReady } as any);

    expect(waitUntilReady).not.toHaveBeenCalled();
    expect(result.missedCount).toBe(1);
    expect(result.dispatchedCount).toBe(1);
    expect(mocks.executeRoutine).toHaveBeenCalledTimes(1);
    expect(mocks.executeRoutine).toHaveBeenCalledWith(
      'wf-plain-only',
      expect.stringContaining('2026-12-19T12:00:00.000Z'),
    );
  });

  // Story: Jonathon's Files-dependent missed workflows dispatch with their precomputed expected fire time once readiness succeeds, probing readiness once per scan
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: readiness succeeding but failing to dispatch, re-probing readiness for every workflow, or recomputing the fire slot after waiting
  it('checks readiness once when ready and dispatches Files-dependent workflows with their precomputed expected fire time', async() => {
    mocks.listByStatus.mockResolvedValue([
      makeScheduledWorkflow('wf-files-a', 'Files Workflow A', 'cat /mnt/sulla-files/a.md'),
      makeScheduledWorkflow('wf-files-b', 'Files Workflow B', 'cat /mnt/sulla-files/b.md'),
    ]);
    const waitUntilReady = vi.fn(async() => {
      // Simulate clock advancing past the next hour boundary while waiting for Files readiness.
      vi.setSystemTime(new Date('2026-12-19T13:05:00.000Z'));
    });

    const result = await runCatchUpScan({}, { waitUntilReady } as any);

    expect(waitUntilReady).toHaveBeenCalledTimes(1);
    expect(result.missedCount).toBe(2);
    expect(result.dispatchedCount).toBe(2);
    expect(mocks.executeRoutine).toHaveBeenNthCalledWith(
      1,
      'wf-files-a',
      expect.stringContaining('2026-12-19T12:00:00.000Z'),
    );
    expect(mocks.executeRoutine).toHaveBeenNthCalledWith(
      2,
      'wf-files-b',
      expect.stringContaining('2026-12-19T12:00:00.000Z'),
    );
  });

  // Story: Deferred workflow manager catch-up entries are counted in the missed/deferred summary with workflow name and node details
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #4352 catch-up cleanup
  // Catches: deferred Files-dependent catch-up entries being omitted from missed/deferred summary counts or losing workflowName/nodeId context
  it('counts deferred manager catch-up entries in missed and deferred summary totals', async() => {
    vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
    mocks.managerIsHealthy.mockResolvedValue(true);
    mocks.managerRequest.mockResolvedValue({
      results: [
        {
          workflowId: 'wf-files-deferred',
          workflowName: 'Daily Files Summary',
          nodeId: 'schedule-1',
          expectedAt: '2026-12-19T12:00:00.000Z',
          status: 'deferred',
          reason: 'Sulla Files not ready after 30000ms',
        },
        {
          workflowId: 'wf-plain-dispatched',
          workflowName: 'Plain Check',
          nodeId: 'schedule-2',
          expectedAt: '2026-12-19T12:00:00.000Z',
          status: 'dispatched',
        },
      ],
    });

    const worker = new CatchUpSchedulesWorker();
    const response = await worker.call({});

    expect(response.success).toBe(true);
    expect(response.result).toContain('2 missed fire(s), 1 dispatched, 1 deferred.');
    expect(response.result).toContain('Daily Files Summary (node schedule-1) — deferred: Sulla Files not ready after 30000ms');
    expect(response.result).toContain('Plain Check (node schedule-2) — dispatched');
  });
});
