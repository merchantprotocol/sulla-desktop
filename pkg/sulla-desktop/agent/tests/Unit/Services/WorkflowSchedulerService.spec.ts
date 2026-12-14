// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const scheduler = vi.hoisted(() => ({
  scheduleJob: vi.fn(),
}));
const manager = vi.hoisted(() => ({
  isHealthy: vi.fn(),
  request: vi.fn(),
  logFallback: vi.fn(),
}));
const workflowModel = vi.hoisted(() => ({ listByStatus: vi.fn() }));

vi.mock('node-schedule', () => ({ default: scheduler }));
vi.mock('@pkg/agent/services/WorkflowManagerClient', () => ({ getWorkflowManagerClient: () => manager }));
vi.mock('@pkg/agent/database/models/WorkflowModel', () => ({ WorkflowModel: workflowModel }));

import { WorkflowSchedulerService } from '@pkg/agent/services/WorkflowSchedulerService';

describe('WorkflowSchedulerService schedule reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    manager.isHealthy.mockResolvedValue(false);
    workflowModel.listByStatus.mockResolvedValue([]);
  });

  // Story: Jonathon gets a loud, actionable report when a requested schedule cannot be armed
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3829
  // Catches: unsupported schedules disappearing from both the active-job list and the unarmed report
  it('reports an unarmable production schedule with workflow and node identity', async() => {
    workflowModel.listByStatus.mockResolvedValue([{
      attributes: {
        id: 'workflow-fixture', name: 'Daily approval fixture', enabled: true,
        definition: { nodes: [{ id: 'schedule-fixture', data: { category: 'trigger', subtype: 'schedule', config: { frequency: 'yearly' } } }] },
      },
    }]);
    const service = new WorkflowSchedulerService();

    await service.refresh();

    expect(service.getScheduledJobs()).toEqual([]);
    expect(service.getUnarmedSchedules()).toEqual([expect.objectContaining({
      workflowId: 'workflow-fixture', workflowName: 'Daily approval fixture', nodeId: 'schedule-fixture',
      reason: expect.stringContaining('yearly'),
    })]);
  });

  // Story: Jonathon keeps seeing every unarmed schedule after ownership moves from Desktop fallback to the workflow manager
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3829 review notes
  // Catches: ownership transfer clearing the only visible reason a scheduled workflow will not run
  it('replaces fallback reporting with the manager unarmed report during ownership transfer', async() => {
    const localJob = { cancel: vi.fn(), nextInvocation: () => new Date('2026-12-15T17:00:00Z') };
    scheduler.scheduleJob.mockReturnValue(localJob);
    workflowModel.listByStatus.mockResolvedValue([{
      attributes: {
        id: 'workflow-local', name: 'Local fixture', enabled: true,
        definition: { nodes: [{ id: 'schedule-local', data: { category: 'trigger', subtype: 'schedule', config: { frequency: 'daily', hour: 9, minute: 0, timezone: 'America/Los_Angeles' } } }] },
      },
    }]);
    const service = new WorkflowSchedulerService();
    await service.refresh();
    expect(service.getScheduledJobs()).toHaveLength(1);

    manager.isHealthy.mockResolvedValue(true);
    manager.request.mockResolvedValue({ unarmed: [{
      workflowId: 'workflow-manager', workflowName: 'Manager fixture', nodeId: 'schedule-manager', reason: 'timezone unavailable',
    }] });

    await (service as any).takeContainerOwnershipIfHealthy();

    expect(localJob.cancel).toHaveBeenCalledOnce();
    expect(service.getScheduledJobs()).toEqual([]);
    expect(service.getUnarmedSchedules()).toEqual([{
      workflowId: 'workflow-manager', workflowName: 'Manager fixture', nodeId: 'schedule-manager', reason: 'timezone unavailable',
    }]);
  });
});
