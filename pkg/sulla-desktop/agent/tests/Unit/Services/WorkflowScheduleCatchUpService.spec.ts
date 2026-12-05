// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { WorkflowScheduleCatchUpService } from '../../../services/WorkflowScheduleCatchUpService';
import { WorkflowSchedulePolicy, WorkflowScheduleSlotKey } from '../../../../../../packages/workflow-engine/src/WorkflowSchedule';

function fixture(now = '2026-01-01T04:01:00.000Z') {
  const workflowId = 'synthetic-four-hour';
  const nodeId = 'schedule-1';
  const rows = [{ attributes: {
    id: workflowId,
    name: 'Synthetic four-hour schedule',
    definition: { nodes: [{ id: nodeId, data: { category: 'trigger', subtype: 'schedule', config: {
      frequency: 'every-minutes', intervalMinutes: 240, timezone: 'America/Los_Angeles',
    } } }] },
  } }];
  const claimed = new Set<string>();
  const dispatched: { workflowId: string; triggerInput: string; triggerKey: string }[] = [];
  const service = new WorkflowScheduleCatchUpService({
    listProductionWorkflows: async() => rows,
    hasTriggerKey: async(triggerKey) => claimed.has(triggerKey),
    hasActiveByWorkflow: async() => false,
    dispatch: async(runWorkflowId, triggerInput, triggerKey) => {
      dispatched.push({ workflowId: runWorkflowId, triggerInput, triggerKey });
      claimed.add(triggerKey);
    },
    now: () => new Date(now),
  }, new WorkflowSchedulePolicy(), 'UTC');

  return { service, claimed, dispatched, workflowId, nodeId };
}

describe('WorkflowScheduleCatchUpService', () => {
  // risk: missed schedule recovery — a four-hour UTC slot is identified by the same boundary as the manager.
  it('recovers the latest missed synthetic slot once and treats a retry as already claimed', async() => {
    const f = fixture();
    const first = await f.service.run();
    expect(first).toMatchObject({ missedCount: 1, dispatchedCount: 1 });
    expect(f.dispatched).toHaveLength(1);
    expect(f.dispatched[0].triggerKey).toBe('schedule:synthetic-four-hour:schedule-1:2026-01-01T04:00:00.000Z');
    expect(f.dispatched[0].triggerInput).toContain('expected at 2026-01-01T04:00:00.000Z');

    const retry = await f.service.run();
    expect(retry).toMatchObject({ missedCount: 0, dispatchedCount: 0 });
    expect(retry.lines[0]).toContain('already claimed; no duplicate dispatch');
    expect(f.dispatched).toHaveLength(1);
  });

  // risk: owner transfer duplicate — a new owner sees a globally claimed manager slot and cannot redispatch it.
  it('does not redispatch a slot already claimed by the manager before cross-owner retry', async() => {
    const f = fixture();
    f.claimed.add(new WorkflowScheduleSlotKey(f.workflowId, f.nodeId, new Date('2026-01-01T04:00:00.000Z')).value());
    const result = await f.service.run();

    expect(result.dispatchedCount).toBe(0);
    expect(result.lines.join('\n')).toContain('already claimed');
    expect(f.dispatched).toHaveLength(0);
  });

  // risk: timezone recovery — extended-interval catch-up uses the UTC occurrence through DST.
  it('recovers the same UTC four-hour slot regardless of the configured local timezone', async() => {
    const workflowId = 'synthetic-four-hour-dst';
    const triggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-1', new Date('2026-03-08T08:00:00.000Z')).value();
    const dispatched: string[] = [];
    const service = new WorkflowScheduleCatchUpService({
      listProductionWorkflows: async() => [{ attributes: { id: workflowId, name: 'Synthetic DST schedule', definition: { nodes: [
        { id: 'schedule-1', data: { category: 'trigger', subtype: 'schedule', config: { frequency: 'every-minutes', intervalMinutes: 240, timezone: 'America/Los_Angeles' } } },
      ] } } }],
      hasTriggerKey: async() => false,
      hasActiveByWorkflow: async() => false,
      dispatch: async(_id, _input, key) => { dispatched.push(key); },
      now: () => new Date('2026-03-08T08:01:00.000Z'),
    }, new WorkflowSchedulePolicy(), 'UTC');
    const result = await service.run();

    expect(result.dispatchedCount).toBe(1);
    expect(dispatched).toEqual([triggerKey]);
  });

  // risk: invalid schedule — malformed intervals remain visible and cannot dispatch on catch-up.
  it('reports an invalid synthetic interval and does not dispatch it', async() => {
    const f = fixture();
    f.service = new WorkflowScheduleCatchUpService({
      listProductionWorkflows: async() => [{ attributes: { ...({ id: f.workflowId, name: 'Bad synthetic schedule' }), definition: { nodes: [
        { id: f.nodeId, data: { category: 'trigger', subtype: 'schedule', config: { frequency: 'every-minutes', intervalMinutes: 90 } } },
      ] } } }],
      hasTriggerKey: async() => false,
      hasActiveByWorkflow: async() => false,
      dispatch: async() => { throw new Error('invalid schedule must not dispatch'); },
      now: () => new Date('2026-01-01T04:01:00.000Z'),
    }, new WorkflowSchedulePolicy(), 'UTC');
    const result = await f.service.run();

    expect(result.dispatchedCount).toBe(0);
    expect(result.lines[0]).toContain('Invalid schedule intervalMinutes (90)');
    expect(f.dispatched).toHaveLength(0);
  });

  // risk: privacy/authorization — catch-up must not disclose an active execution ID from a prior owner.
  it('skips catch-up for an active execution without returning its ID', async() => {
    const f = fixture();
    f.service = new WorkflowScheduleCatchUpService({
      listProductionWorkflows: async() => [{ attributes: {
        id: f.workflowId,
        name: 'Transferred synthetic schedule',
        definition: { nodes: [{ id: f.nodeId, data: { category: 'trigger', subtype: 'schedule', config: {
          frequency: 'every-minutes', intervalMinutes: 240, timezone: 'UTC',
        } } }] },
      } }],
      hasTriggerKey: async() => false,
      hasActiveByWorkflow: async() => true,
      dispatch: async() => { throw new Error('active schedule must not dispatch'); },
      now: () => new Date('2026-01-01T04:01:00.000Z'),
    }, new WorkflowSchedulePolicy(), 'UTC');
    const result = await f.service.run();

    expect(result.dispatchedCount).toBe(0);
    expect(result.lines[0]).toContain('an execution is already active');
    expect(result.lines.join('\n')).not.toContain('executionId');
  });
});
