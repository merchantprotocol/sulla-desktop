// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TestDatabase } from '../../Support/TestDatabase';
import { activateWorkflowOnState } from '../../../tools/workflow/execute_workflow';
import { WorkflowExecutionModel } from '../../../database/models/WorkflowExecutionModel';
import { WorkflowScheduleSlotKey } from '../../../../../../packages/workflow-engine/src/WorkflowSchedule';
import { ManagerWorkflowRunAdmissionRepository } from '../../../../../../services/sulla-workflows/src/Repositories/ManagerWorkflowRunAdmissionRepository';
import type { RequestIdentity } from '../../../../../../services/sulla-workflows/src/auth';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('scheduled workflow admission with real Postgres', () => {
  const database = new TestDatabase();
  let postgres: typeof import('../../../database/PostgresClient').postgresClient;
  let managerPool: Pool | null = null;
  let managerAdmission: ManagerWorkflowRunAdmissionRepository;
  const triggerKeys: string[] = [];

  beforeAll(async() => {
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    managerPool = new Pool({ connectionString: database.appUrl(), max: 4 });
    managerAdmission = new ManagerWorkflowRunAdmissionRepository(managerPool);
    postgres = (await import('../../../database/PostgresClient')).postgresClient;
    await postgres.initialize();
    await postgres.query(`SET search_path TO "${ database.schema }", public`);
  }, 60_000);

  afterEach(async() => {
    for (const triggerKey of triggerKeys.splice(0)) {
      await postgres.query('DELETE FROM workflow_executions WHERE trigger_key = $1', [triggerKey]);
    }
  });

  afterAll(async() => {
    await managerPool?.end();
    await database.dispose();
  });

  const ownerIdentity = (subject: string): RequestIdentity => ({
    kind: 'owner', issuer: 'urn:sulla:test', subject, authorityId: null, organizationId: null, roles: ['owner'], groups: [],
  });

  const managerAdmissionInput = (input: {
    workflowId: string;
    executionId: string;
    triggerKey: string;
    identity: RequestIdentity;
  }) => ({
    ...input,
    workflowName: 'Synthetic four-hour schedule',
    workflowSlug: 'synthetic-four-hour',
    autoRestart: true,
    triggerInput: 'Scheduled trigger fired',
    parentExecutionId: null,
    playbookState: { executionId: input.executionId, messages: [], metadata: {} },
    maxConcurrentRuns: 1,
  });

  // risk: cross-owner dedup must preserve the manager's durable slot without disclosing another identity's execution.
  it('deduplicates manager retries across identities without returning the claimed execution ID', async() => {
    const workflowId = `synthetic-manager-${ randomUUID() }`;
    const triggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-240', new Date('2026-01-01T04:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const managerExecutionId = `manager-${ randomUUID() }`;
    const first = await managerAdmission.admit(managerAdmissionInput({
      workflowId, executionId: managerExecutionId, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }));
    const sameOwnerRetry = await managerAdmission.admit(managerAdmissionInput({
      workflowId, executionId: `retry-${ randomUUID() }`, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }));
    const crossOwnerRetry = await managerAdmission.admit(managerAdmissionInput({
      workflowId, executionId: `retry-${ randomUUID() }`, triggerKey, identity: ownerIdentity('schedule-owner-b'),
    }));

    expect(first).toEqual({ admitted: true, executionId: managerExecutionId });
    expect(sameOwnerRetry).toEqual({ admitted: false, executionId: managerExecutionId, runnerId: null, deduplicated: true });
    expect(crossOwnerRetry).toEqual({ admitted: false, executionId: '', runnerId: '', deduplicated: true });
    expect(JSON.stringify(crossOwnerRetry)).not.toContain(managerExecutionId);
    expect(await database.query('SELECT execution_id,owner_subject FROM workflow_executions WHERE trigger_key=$1', [triggerKey])).toEqual([
      { execution_id: managerExecutionId, owner_subject: 'schedule-owner-a' },
    ]);
  });

  // risk: concurrent schedulers on separate owners must serialize the shared durable slot.
  it('admits only one concurrent manager claim for the same workflow slot', async() => {
    const workflowId = `synthetic-manager-${ randomUUID() }`;
    const triggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-240', new Date('2026-01-01T08:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const results = await Promise.all([
      managerAdmission.admit(managerAdmissionInput({ workflowId, executionId: `manager-${ randomUUID() }`, triggerKey, identity: ownerIdentity('schedule-owner-a') })),
      managerAdmission.admit(managerAdmissionInput({ workflowId, executionId: `manager-${ randomUUID() }`, triggerKey, identity: ownerIdentity('schedule-owner-b') })),
    ]);

    expect(results.filter(result => result.admitted)).toHaveLength(1);
    expect(results.filter(result => result.deduplicated && !result.executionId)).toHaveLength(1);
    expect(await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key=$1', [triggerKey])).toHaveLength(1);
  });

  // risk: a slot-key collision cannot make the manager deduplicate the wrong workflow.
  it('fails closed for a manager slot already claimed by a different workflow', async() => {
    const owningWorkflowId = `synthetic-manager-${ randomUUID() }`;
    const triggerKey = new WorkflowScheduleSlotKey(owningWorkflowId, 'schedule-240', new Date('2026-01-01T12:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const managerExecutionId = `manager-${ randomUUID() }`;
    await managerAdmission.admit(managerAdmissionInput({
      workflowId: owningWorkflowId, executionId: managerExecutionId, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }));

    let errorMessage = '';
    try {
      await managerAdmission.admit(managerAdmissionInput({
        workflowId: `synthetic-other-${ randomUUID() }`,
        executionId: `retry-${ randomUUID() }`,
        triggerKey,
        identity: ownerIdentity('schedule-owner-b'),
      }));
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    expect(errorMessage).toBe('Schedule trigger key conflicts with another workflow.');
    expect(errorMessage).not.toContain(managerExecutionId);
    expect(await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key=$1', [triggerKey])).toEqual([
      { execution_id: managerExecutionId },
    ]);
  });

  // risk: duplicate scheduled execution — fallback must honor the manager's durable unique slot key before starting a graph.
  it('skips Desktop activation when the manager already claimed the exact four-hour slot', async() => {
    const workflowId = `synthetic-schedule-${ randomUUID() }`;
    const nodeId = 'schedule-240';
    const expectedAt = new Date('2026-01-01T04:00:00.000Z');
    const triggerKey = new WorkflowScheduleSlotKey(workflowId, nodeId, expectedAt, { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const managerExecutionId = `manager-${ randomUUID() }`;
    await postgres.query(
      `INSERT INTO workflow_executions
         (execution_id,workflow_id,workflow_name,workflow_slug,status,auto_restart,trigger_input,started_at,updated_at,trigger_key)
       VALUES ($1,$2,'Synthetic four-hour schedule','synthetic-four-hour','running',TRUE,'manager slot',NOW(),NOW(),$3)`,
      [managerExecutionId, workflowId, triggerKey],
    );
    const definition = {
      id: workflowId,
      name: 'Synthetic four-hour schedule',
      description: 'A side-effect-free scheduled workflow fixture.',
      nodes: [{ id: nodeId, data: { category: 'trigger', subtype: 'schedule', label: 'Every four hours', config: { frequency: 'every-minutes', intervalMinutes: 240, timezone: 'UTC' } } }],
      edges: [],
    } as any;
    const localState = { messages: [], metadata: {} } as any;

    const result = await activateWorkflowOnState(localState, { workflowId, definitionSnapshot: definition, triggerKey });
    const persisted = await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key = $1', [triggerKey]);

    expect(result).toMatchObject({ ok: false, skipped: 'duplicate_schedule_slot' });
    expect(result.responseString).toContain('already claimed');
    expect(result.responseString).not.toContain(managerExecutionId);
    expect(localState.metadata.activeWorkflow).toBeUndefined();
    expect(persisted).toHaveLength(1);
    expect(persisted[0].execution_id).toBe(managerExecutionId);
  });

  // risk: ownership transfer race — concurrent manager/fallback claims for one slot admit exactly one run.
  it('atomically admits only one concurrent owner for a synthetic slot', async() => {
    const workflowId = `synthetic-schedule-${ randomUUID() }`;
    const triggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-240', new Date('2026-01-01T08:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const makeState = () => ({ messages: [], metadata: {} } as any);
    const definition = {
      id: workflowId,
      name: 'Synthetic four-hour schedule',
      description: 'A side-effect-free scheduled workflow fixture.',
      nodes: [{ id: 'schedule-240', data: { category: 'trigger', subtype: 'schedule', label: 'Every four hours', config: { frequency: 'every-minutes', intervalMinutes: 240, timezone: 'UTC' } } }],
      edges: [],
    } as any;
    const states = [makeState(), makeState()];

    const results = await Promise.all(states.map(state => activateWorkflowOnState(state, {
      workflowId,
      definitionSnapshot: definition,
      triggerKey,
    })));

    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.filter(result => result.skipped === 'duplicate_schedule_slot')).toHaveLength(1);
    expect(states.filter(state => state.metadata.activeWorkflow)).toHaveLength(1);
    expect(await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key = $1', [triggerKey])).toHaveLength(1);
  });

  // risk: workflow isolation — a key collision cannot silently deduplicate a different workflow.
  it('rejects a colliding key from a different workflow while preserving same-workflow dedup', async() => {
    const ownerWorkflow = 'synthetic:workflow';
    const triggerKey = new WorkflowScheduleSlotKey(ownerWorkflow, 'schedule:1', new Date('2026-01-01T12:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const first = await WorkflowExecutionModel.admit({
      executionId: `owner-${ randomUUID() }`, workflowId: ownerWorkflow, workflowName: 'Synthetic owner', workflowSlug: ownerWorkflow, triggerKey,
    }, { maxConcurrentRuns: 2 });
    const sameWorkflowRetry = await WorkflowExecutionModel.admit({
      executionId: `retry-${ randomUUID() }`, workflowId: ownerWorkflow, workflowName: 'Synthetic owner', workflowSlug: ownerWorkflow, triggerKey,
    }, { maxConcurrentRuns: 2 });

    expect(first).toMatchObject({ admitted: true });
    expect(sameWorkflowRetry).toEqual({ admitted: false, executionId: '' });
    await expect(WorkflowExecutionModel.admit({
      executionId: `collision-${ randomUUID() }`, workflowId: 'synthetic', workflowName: 'Other workflow', workflowSlug: 'other', triggerKey,
    }, { maxConcurrentRuns: 2 })).rejects.toThrow('another workflow');
  });
});
