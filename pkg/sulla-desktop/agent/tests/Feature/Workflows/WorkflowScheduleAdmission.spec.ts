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
import { ManagerWorkflowRunService } from '../../../../../../services/sulla-workflows/src/ManagerWorkflowRunService';
import { ManagerWorkflowScheduleRepository } from '../../../../../../services/sulla-workflows/src/Repositories/ManagerWorkflowScheduleRepository';
import { ManagerWorkflowScheduleService } from '../../../../../../services/sulla-workflows/src/ManagerWorkflowScheduleService';
import { ScheduledWorkflowRunDispatcher } from '../../../../../../services/sulla-workflows/src/ScheduledWorkflowRunDispatcher';
import { WorkflowScheduleCatchUpService } from '../../../services/WorkflowScheduleCatchUpService';
import { WorkflowSchedulePolicy, type WorkflowScheduleJob, type WorkflowScheduleScheduler } from '../../../../../../packages/workflow-engine/src/WorkflowSchedule';
import type { RequestIdentity } from '../../../../../../services/sulla-workflows/src/identityScope';
import { WorkflowConcurrencyLimitError } from '../../../../../../services/sulla-workflows/src/WorkflowConcurrencyLimitError';

class CapturingScheduleJob implements WorkflowScheduleJob {
  constructor(private readonly next: Date) {}

  nextInvocation(): Date { return new Date(this.next) }
  cancel(): boolean { return true }
}

class CapturingWorkflowScheduleScheduler implements WorkflowScheduleScheduler {
  readonly registrations: { spec: { rule: string; tz: string }; callback: (fireDate: Date) => void | Promise<void> }[] = [];

  constructor(private readonly nextInvocation: Date) {}

  scheduleJob(spec: { rule: string; tz: string }, callback: (fireDate: Date) => void | Promise<void>): WorkflowScheduleJob {
    this.registrations.push({ spec, callback });
    return new CapturingScheduleJob(this.nextInvocation);
  }

  async fire(index: number, fireDate: Date): Promise<void> {
    const registration = this.registrations[index];
    if (!registration) throw new Error(`No synthetic scheduler registration at index ${ index }`);
    await registration.callback(fireDate);
  }
}

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('scheduled workflow admission with real Postgres', () => {
  const database = new TestDatabase();
  let postgres: typeof import('../../../database/PostgresClient').postgresClient;
  let managerPool: Pool | null = null;
  let managerAdmission: ManagerWorkflowRunAdmissionRepository;
  let managerScheduleRepository: ManagerWorkflowScheduleRepository;
  const triggerKeys: string[] = [];
  const workflowIds: string[] = [];
  const executionIds: string[] = [];

  beforeAll(async() => {
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    managerPool = new Pool({ connectionString: database.appUrl(), max: 4 });
    managerAdmission = new ManagerWorkflowRunAdmissionRepository(managerPool);
    managerScheduleRepository = new ManagerWorkflowScheduleRepository(managerPool);
    postgres = (await import('../../../database/PostgresClient')).postgresClient;
    await postgres.initialize();
    await postgres.query(`SET search_path TO "${ database.schema }", public`);
  }, 60_000);

  afterEach(async() => {
    for (const triggerKey of triggerKeys.splice(0)) {
      await postgres.query('DELETE FROM workflow_executions WHERE trigger_key = $1', [triggerKey]);
    }
    for (const executionId of executionIds.splice(0)) {
      await postgres.query('DELETE FROM workflow_executions WHERE execution_id = $1', [executionId]);
    }
    for (const workflowId of workflowIds.splice(0)) {
      await postgres.query('DELETE FROM workflows WHERE id = $1', [workflowId]);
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
    triggerInput?: string;
  }) => {
    executionIds.push(input.executionId);
    return {
      ...input,
      workflowName: 'Synthetic four-hour schedule',
      workflowSlug: 'synthetic-four-hour',
      autoRestart: true,
      triggerInput: input.triggerInput ?? 'Scheduled trigger fired',
      parentExecutionId: null,
      playbookState: { executionId: input.executionId, messages: [], metadata: {} },
      maxConcurrentRuns: 1,
    };
  };

  const createManagerRunService = (callbacks: {
    emitStarted?: (executionId: string, workflowId: string, workflowName: string) => Promise<void>;
    launch?: (executionId: string) => Promise<string>;
  } = {}) => {
    let eventAttempts = 0;
    let launchAttempts = 0;
    const dispatcher = new ScheduledWorkflowRunDispatcher({
      emitStarted: async(executionId, workflowId, workflowName) => {
        eventAttempts++;
        await callbacks.emitStarted?.(executionId, workflowId, workflowName);
      },
      releasePreDispatchClaim: (executionId, error) => managerAdmission.releasePreDispatchClaim(executionId, error),
      launch: async(executionId) => {
        launchAttempts++;
        return callbacks.launch ? callbacks.launch(executionId) : `runner-${ executionId }`;
      },
    });

    return {
      service: new ManagerWorkflowRunService(managerAdmission, dispatcher),
      counts: () => ({ eventAttempts, launchAttempts }),
    };
  };

  // risk: cross-owner dedup must preserve the manager's durable slot without disclosing another identity's execution.
  it('composes manager dispatch with cross-owner dedup without returning the claimed execution ID', async() => {
    const workflowId = `synthetic-manager-${ randomUUID() }`;
    const triggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-240', new Date('2026-01-01T04:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const managerExecutionId = `manager-${ randomUUID() }`;
    const fixture = createManagerRunService();
    const first = await fixture.service.start(managerAdmissionInput({
      workflowId, executionId: managerExecutionId, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }));
    const sameOwnerRetry = await fixture.service.start(managerAdmissionInput({
      workflowId, executionId: `retry-${ randomUUID() }`, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }));
    const crossOwnerRetry = await fixture.service.start(managerAdmissionInput({
      workflowId, executionId: `retry-${ randomUUID() }`, triggerKey, identity: ownerIdentity('schedule-owner-b'),
    }));

    expect(first).toEqual({ executionId: managerExecutionId, runnerId: `runner-${ managerExecutionId }` });
    expect(sameOwnerRetry).toEqual({ executionId: managerExecutionId, runnerId: '', deduplicated: true });
    expect(crossOwnerRetry).toEqual({ executionId: '', runnerId: '', deduplicated: true });
    expect(JSON.stringify(crossOwnerRetry)).not.toContain(managerExecutionId);
    expect(fixture.counts()).toEqual({ eventAttempts: 1, launchAttempts: 1 });
    expect(await database.query('SELECT execution_id,owner_subject FROM workflow_executions WHERE trigger_key=$1', [triggerKey])).toEqual([
      { execution_id: managerExecutionId, owner_subject: 'schedule-owner-a' },
    ]);
  });

  // risk: concurrent schedulers on separate owners must serialize the shared durable slot.
  it('admits only one concurrent manager claim for the same workflow slot', async() => {
    const workflowId = `synthetic-manager-${ randomUUID() }`;
    const triggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-240', new Date('2026-01-01T08:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const fixture = createManagerRunService();
    const results = await Promise.all([
      fixture.service.start(managerAdmissionInput({ workflowId, executionId: `manager-${ randomUUID() }`, triggerKey, identity: ownerIdentity('schedule-owner-a') })),
      fixture.service.start(managerAdmissionInput({ workflowId, executionId: `manager-${ randomUUID() }`, triggerKey, identity: ownerIdentity('schedule-owner-b') })),
    ]);

    expect(results.filter(result => !result.deduplicated)).toHaveLength(1);
    expect(results.filter(result => result.deduplicated && !result.executionId)).toHaveLength(1);
    expect(fixture.counts()).toEqual({ eventAttempts: 1, launchAttempts: 1 });
    expect(await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key=$1', [triggerKey])).toHaveLength(1);
  });

  // risk: a slot-key collision cannot make the manager deduplicate the wrong workflow.
  it('fails closed for a manager slot already claimed by a different workflow', async() => {
    const owningWorkflowId = `synthetic-manager-${ randomUUID() }`;
    const triggerKey = new WorkflowScheduleSlotKey(owningWorkflowId, 'schedule-240', new Date('2026-01-01T12:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const managerExecutionId = `manager-${ randomUUID() }`;
    const fixture = createManagerRunService();
    await fixture.service.start(managerAdmissionInput({
      workflowId: owningWorkflowId, executionId: managerExecutionId, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }));

    let errorMessage = '';
    try {
      await fixture.service.start(managerAdmissionInput({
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
    expect(fixture.counts()).toEqual({ eventAttempts: 1, launchAttempts: 1 });
    expect(await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key=$1', [triggerKey])).toEqual([
      { execution_id: managerExecutionId },
    ]);
  });

  // risk: concurrency denial must preserve the global active count without exposing another owner's execution ID.
  it('redacts distinct-owner active IDs when another trigger key hits the manager concurrency limit', async() => {
    const workflowId = `synthetic-manager-${ randomUUID() }`;
    const activeTriggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-a', new Date('2026-01-01T10:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    const deniedTriggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-b', new Date('2026-01-01T14:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(activeTriggerKey, deniedTriggerKey);
    const activeExecutionId = `manager-${ randomUUID() }`;
    const fixture = createManagerRunService();
    await fixture.service.start(managerAdmissionInput({
      workflowId, executionId: activeExecutionId, triggerKey: activeTriggerKey, identity: ownerIdentity('schedule-owner-a'),
    }));

    let limitError: unknown;
    try {
      await fixture.service.start(managerAdmissionInput({
        workflowId, executionId: `manager-${ randomUUID() }`, triggerKey: deniedTriggerKey, identity: ownerIdentity('schedule-owner-b'),
      }));
    } catch (error) {
      limitError = error;
    }

    expect(limitError).toBeInstanceOf(WorkflowConcurrencyLimitError);
    expect(limitError).toMatchObject({ name: 'WorkflowConcurrencyLimitError', limit: 1, activeExecutionIds: [] });
    expect((limitError as Error).message).not.toContain(activeExecutionId);
    expect((limitError as WorkflowConcurrencyLimitError).toResponseBody()).toEqual({
      error: (limitError as Error).message,
      code: 'concurrency_limit',
      activeExecutions: [],
    });
    expect(JSON.stringify((limitError as WorkflowConcurrencyLimitError).toResponseBody())).not.toContain(activeExecutionId);
    expect(fixture.counts()).toEqual({ eventAttempts: 1, launchAttempts: 1 });
    expect(await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key=$1', [activeTriggerKey])).toEqual([
      { execution_id: activeExecutionId },
    ]);
    expect(await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key=$1', [deniedTriggerKey])).toEqual([]);
  });

  // risk: a durable claim released on the known pre-launch event failure must permit exactly one successful retry.
  it('releases the actual manager slot before launch and launches a retry once', async() => {
    const workflowId = `synthetic-manager-${ randomUUID() }`;
    const triggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-240', new Date('2026-01-01T16:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    let eventAttempts = 0;
    const fixture = createManagerRunService({
      emitStarted: async() => {
        eventAttempts++;
        if (eventAttempts === 1) throw new Error('synthetic workflow_started event failure');
      },
    });
    const firstExecutionId = `manager-${ randomUUID() }`;
    await expect(fixture.service.start(managerAdmissionInput({
      workflowId, executionId: firstExecutionId, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }))).rejects.toThrow('synthetic workflow_started event failure');

    expect(await database.query('SELECT status,trigger_key,terminal_reason,error FROM workflow_executions WHERE execution_id=$1', [firstExecutionId])).toEqual([
      { status: 'failed', trigger_key: null, terminal_reason: 'workflow_started event failed before dispatch', error: 'synthetic workflow_started event failure' },
    ]);
    const retryExecutionId = `manager-${ randomUUID() }`;
    const retry = await fixture.service.start(managerAdmissionInput({
      workflowId, executionId: retryExecutionId, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }));

    expect(retry).toEqual({ executionId: retryExecutionId, runnerId: `runner-${ retryExecutionId }` });
    expect(fixture.counts()).toEqual({ eventAttempts: 2, launchAttempts: 1 });
    expect(await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key=$1', [triggerKey])).toEqual([
      { execution_id: retryExecutionId },
    ]);
  });

  // risk: an ambiguous launch failure may already have side effects, so retry must retain the claim and never redispatch.
  it('retains an ambiguous manager claim and prevents a retry from redispatching', async() => {
    const workflowId = `synthetic-manager-${ randomUUID() }`;
    const triggerKey = new WorkflowScheduleSlotKey(workflowId, 'schedule-240', new Date('2026-01-01T20:00:00.000Z'), { frequency: 'every-minutes', intervalMinutes: 240 }).value();
    triggerKeys.push(triggerKey);
    const firstExecutionId = `manager-${ randomUUID() }`;
    const fixture = createManagerRunService({
      launch: async() => { throw new Error('synthetic ambiguous launch failure'); },
    });

    await expect(fixture.service.start(managerAdmissionInput({
      workflowId, executionId: firstExecutionId, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }))).rejects.toThrow('synthetic ambiguous launch failure');
    expect(await database.query('SELECT status,trigger_key FROM workflow_executions WHERE execution_id=$1', [firstExecutionId])).toEqual([
      { status: 'running', trigger_key: triggerKey },
    ]);

    const retry = await fixture.service.start(managerAdmissionInput({
      workflowId, executionId: `retry-${ randomUUID() }`, triggerKey, identity: ownerIdentity('schedule-owner-a'),
    }));

    expect(retry).toEqual({ executionId: firstExecutionId, runnerId: '', deduplicated: true });
    expect(fixture.counts()).toEqual({ eventAttempts: 1, launchAttempts: 1 });
    expect(await database.query('SELECT execution_id FROM workflow_executions WHERE trigger_key=$1', [triggerKey])).toEqual([
      { execution_id: firstExecutionId },
    ]);
  });

  // risk: refresh/catch-up drift — manager and Desktop recovery must see the same persisted 240-minute UTC slot.
  it('arms the manager 240-minute schedule, reports next fire, and prevents catch-up redispatch', async() => {
    if (!managerPool) throw new Error('manager Postgres pool is not initialized');
    const workflowId = `synthetic-manager-schedule-${ randomUUID() }`;
    const workflowName = 'Synthetic manager four-hour schedule';
    const nodeId = 'schedule-240';
    const config = { frequency: 'every-minutes', intervalMinutes: 240, timezone: 'America/Los_Angeles' };
    const definition = { nodes: [{ id: nodeId, data: { category: 'trigger', subtype: 'schedule', label: 'Every four hours', config } }] };
    const identity = ownerIdentity('schedule-owner-refresh');
    const fireDate = new Date('2026-01-01T04:00:00.000Z');
    const nextInvocation = new Date(Date.now() + 60_000);
    const scheduler = new CapturingWorkflowScheduleScheduler(nextInvocation);
    const runFixture = createManagerRunService();
    workflowIds.push(workflowId);
    await managerPool.query(
      `INSERT INTO workflows (id,name,status,enabled,location,definition,owner_issuer,owner_subject)
       VALUES ($1,$2,'production',TRUE,'desktop',$3::jsonb,$4,$5)`,
      [workflowId, workflowName, JSON.stringify(definition), identity.issuer, identity.subject],
    );
    const managerSchedules = new ManagerWorkflowScheduleService(
      managerScheduleRepository,
      scheduler,
      {
        identityForWorkflow: workflow => ownerIdentity(workflow.owner_subject),
        startRun: (input, scheduledIdentity) => runFixture.service.start(managerAdmissionInput({
          workflowId: input.workflowId,
          executionId: `manager-${ randomUUID() }`,
          triggerKey: input.triggerKey,
          identity: scheduledIdentity,
          triggerInput: input.message,
        })),
      },
    );

    try {
      const invalidSchedules: { workflowId: string; workflowName: string; nodeId: string; diagnostic: string }[] = [];
      const armed = await managerSchedules.refresh(identity, invalidSchedules);
      expect(invalidSchedules).toEqual([]);
      expect(scheduler.registrations[0].spec).toEqual({ rule: '0 */4 * * *', tz: 'UTC' });
      expect(armed).toEqual([{
        workflowId,
        workflowName,
        nodeId,
        cronExpression: '0 */4 * * *',
        timezone: 'UTC',
        nextInvocation: nextInvocation.toISOString(),
      }]);

      await scheduler.fire(0, fireDate);
      const managerKey = new WorkflowScheduleSlotKey(workflowId, nodeId, fireDate, config).value();
      expect(await managerScheduleRepository.findTriggerKeyWorkflowId(managerKey)).toBe(workflowId);
      expect(runFixture.counts()).toEqual({ eventAttempts: 1, launchAttempts: 1 });

      let catchUpDispatches = 0;
      const catchUp = new WorkflowScheduleCatchUpService({
        listProductionWorkflows: async() => [{ attributes: { id: workflowId, name: workflowName, enabled: true, definition } }],
        getTriggerKeyWorkflowId: triggerKey => managerScheduleRepository.findTriggerKeyWorkflowId(triggerKey),
        hasActiveByWorkflow: async() => false,
        dispatch: async() => { catchUpDispatches++ },
        now: () => new Date('2026-01-01T04:01:00.000Z'),
      }, new WorkflowSchedulePolicy(), 'UTC');
      const catchUpResult = await catchUp.run();
      expect(catchUpResult).toMatchObject({ missedCount: 0, dispatchedCount: 0 });
      expect(catchUpResult.lines.join('\n')).toContain('already claimed; no duplicate dispatch');
      expect(catchUpDispatches).toBe(0);
    } finally {
      managerSchedules.cancel(identity);
    }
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
