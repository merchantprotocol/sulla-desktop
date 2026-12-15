// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { StopPrincipal } from '../../../app/ValueObjects/StopPrincipal';

import { TestDatabase } from '../../Support/TestDatabase';
import { ReportProgressWorker } from '../../../tools/agents/report_progress';
import { sendJobMessage } from '../../../tools/agents/send_job_message';
import { ReturnResultWorker } from '../../../tools/agents/return_result';
import { ReturnAgentTabContractWorker } from '../../../tools/chat/return_contract';
import { CheckAgentJobsWorker } from '../../../tools/agents/check_agent_jobs';
import { buildSubagentDirectoryContext } from '../../../services/SubagentDirectory';

const { wakeParkedAgent, wakeParkedAgentForMessage, steerOrchestratorMessageIfBusy, steerOrchestratorMessageForMessageIfBusy } = vi.hoisted(() => ({
  wakeParkedAgent: vi.fn(async() => undefined),
  wakeParkedAgentForMessage: vi.fn<(...args: any[]) => Promise<{ disposition: 'woken_now' | 'running_next_step' | 'could_not_wake'; reason?: string }>>(async() => ({ disposition: 'woken_now' })),
  steerOrchestratorMessageIfBusy: vi.fn(() => false),
  steerOrchestratorMessageForMessageIfBusy: vi.fn(() => undefined),
}));
vi.mock('../../../services/BackendGraphWebSocketService', () => ({
  getBackendGraphWebSocketService: () => ({ wakeParkedAgent, wakeParkedAgentForMessage, steerOrchestratorMessageIfBusy, steerOrchestratorMessageForMessageIfBusy }),
}));

class CheckAgentJobsHarness extends CheckAgentJobsWorker {
  runHarness(input: unknown) { return this._validatedCall(input); }
}

class ReturnResultHarness extends ReturnResultWorker {
  runHarness(threadId: string, input: unknown) {
    this.setState({ metadata: { threadId } } as any);
    return this._validatedCall(input);
  }
}

class ReturnContractAliasHarness extends ReturnAgentTabContractWorker {
  runHarness(threadId: string, input: unknown) {
    this.setState({ metadata: { threadId } } as any);
    return this._validatedCall(input);
  }
}

class ReportProgressHarness extends ReportProgressWorker {
  runHarness(threadId: string, input: unknown) {
    this.setState({ metadata: { threadId } } as any);
    return this._validatedCall(input);
  }
}

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('parked manager wake, replay and restart lifecycle (real Postgres)', () => {
  const database = new TestDatabase();
  let registry: typeof import('../../../tools/agents/jobRegistry');
  let messaging: typeof import('../../../database/models/AgentJobMessagingModel');
  let jobDelivery: typeof import('../../../tools/agents/jobDelivery');
  let inbox: typeof import('../../../services/AgentCompletionInbox');
  let recovery: typeof import('../../../services/AgentCompletionRecoveryService');
  let ParkedAgentRehydrator: typeof import('../../../services/ParkedAgentRehydrator').ParkedAgentRehydrator;
  let InterruptedAgentRecoveryService: typeof import('../../../services/InterruptedAgentRecoveryService').InterruptedAgentRecoveryService;
  let agentJobProvider: typeof import('../../../app/Providers/AgentJobServiceProvider').agentJobProvider;
  let AgentJobServiceProvider: typeof import('../../../app/Providers/AgentJobServiceProvider').AgentJobServiceProvider;

  beforeAll(async() => {
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    const { postgresClient } = await import('../../../database/PostgresClient');
    await postgresClient.initialize();
    await postgresClient.query(`SET search_path TO "${ database.schema }", public`);
    await database.applyMigrations();
    registry = await import('../../../tools/agents/jobRegistry');
    messaging = await import('../../../database/models/AgentJobMessagingModel');
    jobDelivery = await import('../../../tools/agents/jobDelivery');
    inbox = await import('../../../services/AgentCompletionInbox');
    recovery = await import('../../../services/AgentCompletionRecoveryService');
    ParkedAgentRehydrator = (await import('../../../services/ParkedAgentRehydrator')).ParkedAgentRehydrator;
    InterruptedAgentRecoveryService = (await import('../../../services/InterruptedAgentRecoveryService')).InterruptedAgentRecoveryService;
    const providerModule = await import('../../../app/Providers/AgentJobServiceProvider');
    agentJobProvider = providerModule.agentJobProvider;
    AgentJobServiceProvider = providerModule.AgentJobServiceProvider;
  }, 60_000);
  afterAll(async() => database.dispose());
  afterEach(async() => {
    inbox.clearCompletionInboxes();
    wakeParkedAgent.mockClear();
    wakeParkedAgentForMessage.mockReset().mockResolvedValue({ disposition: 'woken_now' });
    // Keep the shared migrated schema fast while isolating restart sweeps from
    // running jobs intentionally left behind by earlier lifecycle scenarios.
    await database.query('TRUNCATE TABLE agent_jobs CASCADE');
  });

  // Known-good agent identities: resolve() refuses to rehydrate an agent it
  // cannot find a definition for, so the test double only needs to answer
  // for the two slugs these scenarios use.
  const definitions = { findBySlug: async(slug: string) => (['coding-manager', 'codex-sol-worker'].includes(slug) ? { slug, enabled: true, status: 'production' } : null) };

  it('a) wakes a parked manager as itself when its child\'s contract returns', async() => {
    // risk: a completion wakes the wrong agent, or rehydrates the manager under the default persona instead of its own identity
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId: 'wake-a-manager-thread', depth: 1 }],
      'sulla-desktop', 'wake-a-root-thread',
    );
    await registry.parkJobTask(manager.jobId, 0, 1);
    const child = await registry.createJob(
      [{ agentId: 'codex-sol-worker', label: 'worker', prompt: 'build', status: 'running', threadId: 'wake-a-worker-thread', depth: 2 }],
      'coding-manager', 'wake-a-manager-thread',
    );

    // The child returns its contract — the exact sequence return_result.ts runs.
    await registry.recordTaskReturn(child.jobId, 0, { result: { done: true }, status: 'completed' });
    const completed = (await registry.getJob(child.jobId))!;
    const results = [{ label: 'worker', status: 'completed' as const, output: 'built', threadId: 'wake-a-worker-thread' }];
    await registry.completeJob(child.jobId, results);
    const delivered = await jobDelivery.deliverJobCompletion(completed, results);
    expect(delivered).toBe(true);

    // Resolve who owns that thread with the real, Postgres-backed rehydrator —
    // the only stand-in is the static agent-definition lookup.
    const rehydrator = new ParkedAgentRehydrator(agentJobProvider.jobs, definitions, registry.failJob, () => {});
    const identity = await rehydrator.resolve('wake-a-manager-thread');
    expect(identity).toMatchObject({ agentId: 'coding-manager', taskIndex: 0 });
    expect(identity?.job.jobId).toBe(manager.jobId);

    // The completion is queued under the manager's OWN identity (its agentId
    // as channel, its own threadId) — it wakes the manager as itself, not a
    // different default agent.
    const queued = inbox.takeAgentCompletions('coding-manager', 'wake-a-manager-thread');
    expect(queued).toHaveLength(1);
    expect(queued[0].jobId).toBe(child.jobId);
  });

  it('hands one accepted parallel result to its parent while runner and sibling remain held live', async() => {
    // risk: orchestration liveness — a slow runner or sibling must not delay an already accepted contract.
    const job = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'first', prompt: 'first', status: 'running', threadId: 'immediate-first-thread', spawnMode: 'async' },
      { agentId: 'codex-sol-worker', label: 'sibling', prompt: 'second', status: 'running', threadId: 'immediate-sibling-thread', spawnMode: 'async' },
    ], 'sulla-desktop', 'immediate-parent-thread');
    let releaseRunner!: () => void;
    let releaseSibling!: () => void;
    let runnerSettled = false;
    let siblingSettled = false;
    const runnerBarrier = new Promise<void>(resolve => { releaseRunner = resolve; });
    const siblingBarrier = new Promise<void>(resolve => { releaseSibling = resolve; });
    const wakeHints: string[] = [];
    inbox.registerCompletionIdleDispatcher((channel, threadId) => wakeHints.push(`${ channel }/${ threadId }`));
    const returnCall = new ReturnResultHarness().runHarness('immediate-first-thread', { result: { accepted: 'first-result' } });
    // Model the runner's post-return cleanup and the sibling execution with explicit
    // barriers: neither lifecycle can settle before the parent receipt assertions.
    const runner = (async() => { await returnCall; await runnerBarrier; runnerSettled = true; })();
    const sibling = (async() => { await siblingBarrier; siblingSettled = true; })();

    try {
      const returned = await returnCall;
      const queued = inbox.takeAgentCompletions('sulla-desktop', 'immediate-parent-thread');
      const persisted = await registry.getJob(job.jobId);

      expect(returned.successBoolean).toBe(true);
      expect(wakeHints).toEqual(['sulla-desktop/immediate-parent-thread']);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ jobId: job.jobId, taskIndex: 0, acceptedResult: true });
      expect(queued[0].results[0].result).toEqual({ accepted: 'first-result' });
      expect(runnerSettled).toBe(false);
      expect(siblingSettled).toBe(false);
      expect(persisted?.tasks.map(task => task.status)).toEqual(['running', 'running']);
      expect(persisted?.tasks[0].completion).toBeUndefined();
      expect(persisted?.tasks[0].acceptedResult?.result).toEqual({ accepted: 'first-result' });
    } finally {
      // The barriers are released only after the parent receipt assertions above.
      releaseRunner();
      releaseSibling();
      await Promise.all([runner, sibling]);
    }
  });

  it('offers the first sequential child result without advancing its queued successor', async() => {
    // risk: scheduling correctness — the result handoff must not settle the running task or advance the sequential runner itself.
    const job = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'first', prompt: 'first', status: 'running', threadId: 'sequential-first-thread' },
      { agentId: 'codex-sol-worker', label: 'second', prompt: 'second', status: 'queued', threadId: 'sequential-second-thread' },
    ], 'sulla-desktop', 'sequential-parent-thread');

    const returned = await new ReturnResultHarness().runHarness('sequential-first-thread', { result: { accepted: 'first' } });
    const queued = inbox.takeAgentCompletions('sulla-desktop', 'sequential-parent-thread');
    const persisted = await registry.getJob(job.jobId);

    expect(returned.successBoolean).toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0].taskIndex).toBe(0);
    expect(persisted?.tasks.map(task => task.status)).toEqual(['running', 'queued']);
    expect(persisted?.status).toBe('running');
  });

  it('uses the same immediate path through the return_contract alias, including tab settlement', async() => {
    // risk: compatibility routing — the legacy shell-facing alias must not regress to waiting for runner settlement.
    const tab = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'tab worker', prompt: 'return', status: 'running', threadId: 'immediate-tab-thread' },
    ], 'sulla-desktop', 'immediate-tab-parent', { visibility: 'tab' });

    const returned = await new ReturnContractAliasHarness().runHarness('immediate-tab-thread', { result: { accepted: true } });
    const queued = inbox.takeAgentCompletions('sulla-desktop', 'immediate-tab-parent');
    const settled = await registry.getJob(tab.jobId);

    expect(returned.successBoolean).toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ jobId: tab.jobId, taskIndex: 0, acceptedResult: true });
    expect(queued[0].results[0].result).toEqual({ accepted: true });
    expect(settled?.status).toBe('completed');
  });

  it('keeps authorization and schema rejection ahead of the accepted-result handoff', async() => {
    // risk: permission/data integrity — invalid child ownership or payloads must never enter the parent inbox.
    const owned = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'owner', prompt: 'p', status: 'running', threadId: 'auth-owner-thread' },
    ], 'sulla-desktop', 'auth-parent-thread');
    const unauthorized = await new ReturnResultHarness().runHarness('not-owner-thread', { result: { ok: true } });
    expect(unauthorized.successBoolean).toBe(false);
    expect((await registry.getJob(owned.jobId))?.tasks[0].returnedAt).toBeUndefined();

    const strict = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'strict', prompt: 'p', status: 'running', threadId: 'schema-owner-thread',
        contract: { name: 'strict', schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } }, additionalProperties: false } } },
    ], 'sulla-desktop', 'schema-parent-thread');
    const invalid = await new ReturnResultHarness().runHarness('schema-owner-thread', { result: { wrong: true } });
    expect(invalid.successBoolean).toBe(false);
    expect((await registry.getJob(strict.jobId))?.tasks[0].returnedAt).toBeUndefined();
    expect(inbox.takeAgentCompletions('sulla-desktop', 'auth-parent-thread')).toEqual([]);
    expect(inbox.takeAgentCompletions('sulla-desktop', 'schema-parent-thread')).toEqual([]);
  });

  it('replays the durable accepted winner after runner stop/restart and coalesces later settlement', async() => {
    // risk: crash/recovery correctness — runner stop after acceptance must not erase the winner or replay it twice.
    const job = await registry.createJob([
      { agentId: 'codex-sol-worker', label: 'recovered', prompt: 'work', status: 'running', threadId: 'accepted-recovery-thread' },
    ], 'recovery-parent', 'accepted-recovery-parent-thread');
    const returned = await new ReturnResultHarness().runHarness('accepted-recovery-thread', { result: { winner: 'accepted' } });
    expect(returned.successBoolean).toBe(true);
    expect(inbox.takeAgentCompletions('recovery-parent', 'accepted-recovery-parent-thread')).toHaveLength(1);
    expect(await registry.stopJobTask(job.jobId, 0, StopPrincipal.human(), 'runner stopped after return')).toBe('stopped');

    // A crash after enqueue and an ensuing runner stop, but before graph acknowledgement,
    // loses only process-local inbox state; the accepted task record remains replayable.
    inbox.clearCompletionInboxes();
    await recovery.recoverPendingAgentCompletions();
    const replayed = inbox.takeAgentCompletions('recovery-parent', 'accepted-recovery-parent-thread');
    expect(replayed).toHaveLength(1);
    expect(replayed[0]).toMatchObject({ jobId: job.jobId, taskIndex: 0, acceptedResult: true });
    expect(replayed[0].results[0].result).toEqual({ winner: 'accepted' });

    const lateFailure = { label: 'recovered', status: 'error' as const, output: 'runner failed after return', threadId: 'accepted-recovery-thread' };
    await registry.completeJob(job.jobId, [lateFailure]);
    await jobDelivery.deliverJobCompletion(await registry.getJob(job.jobId) as any, [lateFailure]);
    expect((await registry.getJob(job.jobId))?.results[0].result).toEqual({ winner: 'accepted' });
    expect(inbox.takeAgentCompletions('recovery-parent', 'accepted-recovery-parent-thread')).toEqual([]);
  });

  it('b) delivers a completion wake exactly once, and redelivers once if the turn never consumed it', async() => {
    // risk: a crash before the graph turn runs loses the completion forever, or a replay sweep double-delivers it
    const job = await registry.createJob(
      [{ agentId: 'worker', label: 'replay', prompt: 'work', status: 'running' }],
      'replay-parent', 'replay-parent-thread',
    );
    const results = [{ label: 'replay', status: 'completed' as const, output: 'done', threadId: '' }];
    await registry.recordTaskCompletion(job.jobId, 0, results[0]);
    await registry.completeJob(job.jobId, results);
    expect(await jobDelivery.deliverJobCompletion(await registry.getJob(job.jobId) as any, results)).toBe(true);
    expect((await registry.getPendingCompletions()).map(j => j.jobId)).toContain(job.jobId);

    // The turn takes the batch off the live inbox but then crashes before
    // reaching dispatchToAgent's finally block — turnConsumedInput never
    // becomes true, so the durable row is deliberately left un-acked.
    expect(inbox.takeAgentCompletions('replay-parent', 'replay-parent-thread').map(e => e.jobId)).toContain(job.jobId);
    expect((await registry.getPendingCompletions()).map(j => j.jobId)).toContain(job.jobId);

    // A boot-time replay sweep runs with a fresh process-local claim store and must redeliver it — once.
    inbox.clearCompletionInboxes();
    await recovery.recoverPendingAgentCompletions();
    const redelivered = inbox.takeAgentCompletions('replay-parent', 'replay-parent-thread');
    expect(redelivered.map(e => e.jobId)).toContain(job.jobId);

    // This time the turn runs to completion — dispatchToAgent's finally block
    // acks it, exactly like markCompletionDelivered() does for turnConsumedInput===true.
    await registry.markCompletionDelivered(job.jobId);
    await registry.markCompletionDelivered(job.jobId);
    expect((await registry.getPendingCompletions()).map(j => j.jobId)).not.toContain(job.jobId);

    // A later replay sweep must not resurrect an already-consumed completion.
    await recovery.recoverPendingAgentCompletions();
    expect(inbox.takeAgentCompletions('replay-parent', 'replay-parent-thread')).toEqual([]);
  });

  it('b2) persists a consumed task acknowledgement after its job is terminal and recovers only the unconsumed task', async() => {
    // risk: completeJob makes the row terminal before the parent consumes its
    // wake, so a status-gated acknowledgement is lost and restart duplicates it.
    const consumed = await registry.createJob(
      [{ agentId: 'worker', label: 'consumed', prompt: 'work', status: 'running' }],
      'terminal-ack-parent', 'terminal-ack-parent-thread',
    );
    const consumedResult = { label: 'consumed', status: 'completed' as const, output: 'done', threadId: '' };
    await registry.recordTaskCompletion(consumed.jobId, 0, consumedResult);
    await registry.completeJob(consumed.jobId, [consumedResult]);

    const unconsumed = await registry.createJob(
      [{ agentId: 'worker', label: 'unconsumed', prompt: 'work', status: 'running' }],
      'terminal-ack-parent', 'terminal-ack-parent-thread',
    );
    const unconsumedResult = { label: 'unconsumed', status: 'completed' as const, output: 'pending', threadId: '' };
    await registry.recordTaskCompletion(unconsumed.jobId, 0, unconsumedResult);
    await registry.completeJob(unconsumed.jobId, [unconsumedResult]);

    // A fresh service models the parent consuming the wake after settlement.
    const consumingProvider = new AgentJobServiceProvider();
    await consumingProvider.service.markTaskCompletionDelivered(consumed.jobId, 0);

    // Another fresh provider models restart: only durable Postgres state is visible.
    const restartedProvider = new AgentJobServiceProvider();
    expect((await restartedProvider.jobs.job(consumed.jobId))?.tasks[0].completionDeliveredAt).toEqual(expect.any(Number));
    expect((await restartedProvider.jobs.job(unconsumed.jobId))?.tasks[0].completionDeliveredAt).toBeUndefined();
    const pending = await restartedProvider.service.getPendingCompletions();
    expect(pending.map(job => job.jobId)).not.toContain(consumed.jobId);
    expect(pending.map(job => job.jobId)).toContain(unconsumed.jobId);

    inbox.clearCompletionInboxes();
    await recovery.recoverPendingAgentCompletions();
    const recovered = inbox.takeAgentCompletions('terminal-ack-parent', 'terminal-ack-parent-thread');
    expect(recovered.map(item => item.jobId)).toEqual([unconsumed.jobId]);
  });

  it('b3) does not recover a completed legacy job whose job-level acknowledgement predates per-task acknowledgements', async() => {
    // risk: upgrades replay every historical contract because old rows have
    // only completion_delivered_at and no task.completionDeliveredAt.
    const job = await registry.createJob(
      [{ agentId: 'worker', label: 'legacy', prompt: 'work', status: 'running' }],
      'legacy-parent', 'legacy-parent-thread',
    );
    const result = { label: 'legacy', status: 'completed' as const, output: 'handled before upgrade', threadId: '' };
    await registry.recordTaskCompletion(job.jobId, 0, result);
    await registry.completeJob(job.jobId, [result]);
    await registry.markCompletionDelivered(job.jobId);

    const persisted = await agentJobProvider.jobs.job(job.jobId);
    expect(persisted?.completionDeliveredAt).toEqual(expect.any(Number));
    expect(persisted?.tasks[0].completionDeliveredAt).toBeUndefined();
    expect((await registry.getPendingCompletions()).map(item => item.jobId)).not.toContain(job.jobId);

    await recovery.recoverPendingAgentCompletions();
    expect(inbox.takeAgentCompletions('legacy-parent', 'legacy-parent-thread')).toEqual([]);
  });

  it.each(['failed', 'stopped'] as const)('b4) writes the job acknowledgement for a %s job after every task is acknowledged', async(status) => {
    // risk: terminal status gates discard the durable job acknowledgement,
    // causing failed and stopped results to replay after every restart.
    const job = await registry.createJob(
      [{ agentId: 'worker', label: status, prompt: 'work', status: 'running' }],
      `${ status }-parent`, `${ status }-parent-thread`,
    );
    const result = { label: status, status: 'error' as const, output: `${ status } result`, threadId: '' };
    await registry.recordTaskCompletion(job.jobId, 0, result);
    if (status === 'failed') {
      await registry.completeJob(job.jobId, [result]);
    } else {
      const persisted = (await agentJobProvider.jobs.job(job.jobId))!;
      await agentJobProvider.jobs.stop(job.jobId, persisted.tasks, { system: 'test' }, 'test stop');
      await agentJobProvider.jobs.saveStoppedResults(job.jobId, [result], persisted.tasks);
    }

    const consumingProvider = new AgentJobServiceProvider();
    await consumingProvider.service.markTaskCompletionDelivered(job.jobId, 0);
    const acknowledged = await consumingProvider.jobs.job(job.jobId);
    expect(acknowledged?.status).toBe(status);
    expect(acknowledged?.tasks[0].completionDeliveredAt).toEqual(expect.any(Number));
    expect(acknowledged?.completionDeliveredAt).toEqual(expect.any(Number));
    expect((await consumingProvider.service.getPendingCompletions()).map(item => item.jobId)).not.toContain(job.jobId);
  });

  it('b5) recovers only the unacknowledged task in a two-task job and recovers nothing after its acknowledgement', async() => {
    // risk: a partial parent turn either duplicates the consumed sibling or
    // loses the sibling that has not entered a parent turn yet.
    const job = await registry.createJob([
      { agentId: 'worker', label: 'first', prompt: 'one', status: 'running' },
      { agentId: 'worker', label: 'second', prompt: 'two', status: 'running' },
    ], 'partial-parent', 'partial-parent-thread');
    const results = [
      { label: 'first', status: 'completed' as const, output: 'one', threadId: '' },
      { label: 'second', status: 'completed' as const, output: 'two', threadId: '' },
    ];
    await registry.recordTaskCompletion(job.jobId, 0, results[0]);
    await registry.recordTaskCompletion(job.jobId, 1, results[1]);
    await registry.completeJob(job.jobId, results);
    await registry.markTaskCompletionDelivered(job.jobId, 0);

    await recovery.recoverPendingAgentCompletions();
    const recovered = inbox.takeAgentCompletions('partial-parent', 'partial-parent-thread');
    expect(recovered.map(item => item.taskIndex)).toEqual([1]);

    await registry.markTaskCompletionDelivered(job.jobId, 1);
    expect((await registry.getPendingCompletions()).map(item => item.jobId)).not.toContain(job.jobId);
    await recovery.recoverPendingAgentCompletions();
    expect(inbox.takeAgentCompletions('partial-parent', 'partial-parent-thread')).toEqual([]);
  });

  it('c) send_job_message wakes a parked manager without acking before consumption, then its progress and return stay on the same job and wake its parent', async() => {
    // risk: the ack fires at injection time (before the woken turn ran), losing or duplicating the orchestrator instruction
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId: 'wake-c-manager-thread', depth: 1 }],
      'sulla-desktop', 'wake-c-root-thread',
    );
    await registry.parkJobTask(manager.jobId, 0, 1);

    const response = await sendJobMessage({ jobId: manager.jobId, message: 'continue the same goal' });
    expect(response.successBoolean).toBe(true);
    expect(wakeParkedAgent).toHaveBeenCalledWith('sulla-desktop', 'wake-c-manager-thread', 'continue the same goal', 'coding-manager', expect.objectContaining({ jobId: manager.jobId, taskIndex: 0 }));

    // send_job_message must NOT have acked yet — only dispatchToAgent's
    // finally block does, once the woken turn actually ran.
    const pending = await messaging.AgentJobMessagingModel.pendingMessagesForThread('wake-c-manager-thread');
    expect(pending).toHaveLength(1);

    // Simulate the woken turn succeeding — the exact call dispatchToAgent's
    // finally block makes once turnConsumedInput is true.
    await messaging.AgentJobMessagingModel.markMessagesDelivered([pending[0].id], 'wake-c-manager-thread');
    expect(await messaging.AgentJobMessagingModel.pendingMessagesForThread('wake-c-manager-thread')).toEqual([]);

    // The woken manager's own report_progress and return_result land on the
    // SAME job/task — rehydration didn't fork a second job for this thread.
    const progressWorker = new ReportProgressHarness();
    const progress = JSON.parse((await progressWorker.runHarness('wake-c-manager-thread', { step: 'woken', summary: 'resumed after wake' })).responseString!);
    expect(progress.jobId).toBe(manager.jobId);
    expect(progress.taskIndex).toBe(0);
    const defaultStep = JSON.parse((await progressWorker.runHarness('wake-c-manager-thread', { summary: 'Default milestone' })).responseString!);
    expect(defaultStep.checkin.step).toBe('progress');

    await registry.recordTaskReturn(manager.jobId, 0, { result: { answer: 1 }, status: 'completed' });
    const results = [{ label: 'manager', status: 'completed' as const, output: 'epic done', threadId: 'wake-c-manager-thread' }];
    await registry.completeJob(manager.jobId, results);
    expect(await jobDelivery.deliverJobCompletion(await registry.getJob(manager.jobId) as any, results)).toBe(true);
    expect(inbox.takeAgentCompletions('sulla-desktop', 'wake-c-root-thread').map(e => e.jobId)).toContain(manager.jobId);
  });

  it('d) a simulated restart resumes the running worker (not failed), never resurrects terminal jobs, and the worker\'s later contract still wakes the parked manager', async() => {
    // risk: restart recovery marks a live worker failed, or resurrects a job that already finished
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId: 'restart-d-manager-thread', depth: 1 }],
      'sulla-desktop', 'restart-d-root-thread',
    );
    await registry.parkJobTask(manager.jobId, 0, 1);
    const worker = await registry.createJob(
      [{ agentId: 'codex-sol-worker', label: 'worker', prompt: 'build', status: 'running', threadId: 'restart-d-worker-thread', depth: 2 }],
      'coding-manager', 'restart-d-manager-thread',
    );
    const terminal = await registry.createJob(
      [{ agentId: 'worker', label: 'done-already', prompt: 'work', status: 'running' }],
      'someone', 'restart-d-terminal-thread',
    );
    await registry.completeJob(terminal.jobId, [{ label: 'done-already', status: 'completed', output: 'ok', threadId: '' }]);
    await registry.markCompletionDelivered(terminal.jobId);

    // A fresh recovery service bound straight to the repository models a cold
    // restart: no hot cache, no in-memory waiters, Postgres is the only truth.
    const resumed: Array<{ jobId: string; taskIndex: number }> = [];
    const failed: string[] = [];
    const bootRecovery = new InterruptedAgentRecoveryService(
      agentJobProvider.states,
      async(job, taskIndex) => { resumed.push({ jobId: job.jobId, taskIndex }) },
      (job) => { failed.push(job.jobId) },
      2,
    );
    await bootRecovery.recover();

    expect(resumed.map(r => r.jobId)).toContain(worker.jobId);
    expect(failed).toEqual([]);
    const workerRow = await agentJobProvider.jobs.job(worker.jobId);
    expect(workerRow).toMatchObject({ status: 'running', restartResumeCount: 1 });
    const managerRow = await agentJobProvider.jobs.job(manager.jobId);
    expect(managerRow?.status).toBe('parked');
    const terminalRow = await agentJobProvider.jobs.job(terminal.jobId);
    expect(terminalRow?.status).toBe('completed');

    // A second restart sweep must not touch the parked manager and must not
    // re-fail or re-resume a job it already handled unless still running.
    await bootRecovery.recover();
    expect((await agentJobProvider.jobs.job(manager.jobId))?.status).toBe('parked');

    // The resumed worker now finishes — its contract must still wake the
    // SAME parked manager thread, proving restart never lost that linkage.
    await registry.recordTaskReturn(worker.jobId, 0, { result: { built: true }, status: 'completed' });
    const results = [{ label: 'worker', status: 'completed' as const, output: 'built', threadId: 'restart-d-worker-thread' }];
    await registry.completeJob(worker.jobId, results);
    expect(await jobDelivery.deliverJobCompletion(await registry.getJob(worker.jobId) as any, results)).toBe(true);
    expect(inbox.takeAgentCompletions('coding-manager', 'restart-d-manager-thread').map(e => e.jobId)).toContain(worker.jobId);
  });

  it('e) a stale wake target does not abort send_job_message, and the other task is still woken', async() => {
    // risk: wakeParkedAgent throwing for one target (job finished/stopped, or
    // its agent definition went missing, between targetsForJob and the wake)
    // aborts the whole tool call, stranding the message queued for every
    // other target in the same send_job_message call
    const manager = await registry.createJob(
      [
        { agentId: 'coding-manager', label: 'manager-a', prompt: 'epic a', status: 'running', threadId: 'wake-e-thread-a', depth: 1 },
        { agentId: 'coding-manager', label: 'manager-b', prompt: 'epic b', status: 'parked', threadId: 'wake-e-thread-b', depth: 1 },
      ],
      'sulla-desktop', 'wake-e-root-thread',
    );
    // parkJobTask flips job.status and task 0's status together; task 1 was
    // already created 'parked' above so both read as parked task targets.
    await registry.parkJobTask(manager.jobId, 0, 1);

    wakeParkedAgentForMessage.mockImplementation(async(_channel: string, threadId: string) => threadId === 'wake-e-thread-a'
      ? { disposition: 'could_not_wake', reason: `Thread ${ threadId } is not a parked agent job.` }
      : { disposition: 'woken_now' });

    const response = await sendJobMessage({ jobId: manager.jobId, message: 'continue the same goal' });

    expect(response.successBoolean).toBe(true);
    expect(response.responseString).toMatch(/woken now/i);
    expect(response.result).toMatchObject({ outcomes: [
      { taskIndex: 0, disposition: 'could_not_wake', queued: true, reason: expect.stringContaining('not a parked agent job') },
      { taskIndex: 1, disposition: 'woken_now', queued: true },
    ] });
    expect(wakeParkedAgentForMessage).toHaveBeenCalledTimes(2);
    expect(wakeParkedAgentForMessage).toHaveBeenCalledWith('sulla-desktop', 'wake-e-thread-b', 'continue the same goal', 'coding-manager', expect.objectContaining({ taskIndex: 1 }));

    // The failed target's message is untouched — still pending, job not
    // resurrected or otherwise mutated by the failure.
    expect(await messaging.AgentJobMessagingModel.pendingMessagesForThread('wake-e-thread-a')).toHaveLength(1);
    expect((await registry.getJob(manager.jobId))?.status).toBe('parked');

    wakeParkedAgentForMessage.mockResolvedValue({ disposition: 'woken_now' });
  });

  it('f) a multi-task job keeps its still-running sibling claimable for restart recovery even after another task in the same job parks', async() => {
    // risk: parkJobTask flipping the WHOLE job to 'parked' hides a sibling task's own job from claimInterruptedJobs, so a genuinely orphaned run never resumes after a restart
    const job = await registry.createJob(
      [
        { agentId: 'codex-sol-worker', label: 'worker-sibling', prompt: 'build', status: 'running', threadId: 'multi-f-worker-thread', depth: 1 },
        { agentId: 'coding-manager', label: 'manager-sibling', prompt: 'own epic', status: 'running', threadId: 'multi-f-manager-thread', depth: 1 },
      ],
      'sulla-desktop', 'multi-f-root-thread',
    );
    await registry.parkJobTask(job.jobId, 1, 0);

    // Job-level status is a rollup: the still-running sibling keeps it 'running'.
    const parked = await agentJobProvider.jobs.job(job.jobId);
    expect(parked?.status).toBe('running');
    expect(parked?.tasks[0].status).toBe('running');
    expect(parked?.tasks[1].status).toBe('parked');

    // A fresh recovery service bound straight to the repository models a cold restart.
    const resumed: Array<{ jobId: string; taskIndex: number }> = [];
    const bootRecovery = new InterruptedAgentRecoveryService(
      agentJobProvider.states,
      async(resumedJob, taskIndex) => { resumed.push({ jobId: resumedJob.jobId, taskIndex }) },
      () => {},
      2,
    );
    await bootRecovery.recover();

    // Only the still-running sibling is reclaimed; the parked manager task is left alone.
    expect(resumed).toEqual([{ jobId: job.jobId, taskIndex: 0 }]);
    const afterRecovery = await agentJobProvider.jobs.job(job.jobId);
    expect(afterRecovery?.tasks[1].status).toBe('parked');
    expect(afterRecovery?.restartResumeCount).toBe(1);
  });

  it('g) a parked manager sharing its job with a running sibling is still found and woken by its own child worker\'s contract', async() => {
    // risk: resolve() gates rehydration on the job-level rollup status, so a running sibling keeps the job 'running' and the manager's own individually-parked task is never recognised as dormant
    const manager = await registry.createJob(
      [
        { agentId: 'codex-sol-worker', label: 'worker-sibling', prompt: 'build', status: 'running', threadId: 'multi-g-worker-sibling-thread', depth: 1 },
        { agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId: 'multi-g-manager-thread', depth: 1 },
      ],
      'sulla-desktop', 'multi-g-root-thread',
    );
    await registry.parkJobTask(manager.jobId, 1, 1);
    expect((await agentJobProvider.jobs.job(manager.jobId))?.status).toBe('running');

    const child = await registry.createJob(
      [{ agentId: 'codex-sol-worker', label: 'worker', prompt: 'build', status: 'running', threadId: 'multi-g-child-thread', depth: 2 }],
      'coding-manager', 'multi-g-manager-thread',
    );

    // The task-level rehydrator must find the manager's own task as parked,
    // independent of the job's rollup status staying 'running'.
    const rehydrator = new ParkedAgentRehydrator(agentJobProvider.jobs, definitions, registry.failJob, () => {});
    const identity = await rehydrator.resolve('multi-g-manager-thread');
    expect(identity).toMatchObject({ agentId: 'coding-manager', taskIndex: 1 });
    expect(identity?.job.jobId).toBe(manager.jobId);

    // The child's contract return must wake that exact manager thread.
    await registry.recordTaskReturn(child.jobId, 0, { result: { done: true }, status: 'completed' });
    const results = [{ label: 'worker', status: 'completed' as const, output: 'built', threadId: 'multi-g-child-thread' }];
    await registry.completeJob(child.jobId, results);
    expect(await jobDelivery.deliverJobCompletion(await registry.getJob(child.jobId) as any, results)).toBe(true);
    expect(inbox.takeAgentCompletions('coding-manager', 'multi-g-manager-thread').map(e => e.jobId)).toContain(child.jobId);
  });

  it('h) a completed, stopped, or failed job is never reclaimed by restart recovery', async() => {
    // risk: restart recovery resurrects settled work and re-dispatches a duplicate, irreversible side effect
    const completed = await registry.createJob([{ agentId: 'worker', label: 'done', prompt: 'x', status: 'running', threadId: 'terminal-h-completed-thread' }]);
    await registry.completeJob(completed.jobId, [{ label: 'done', status: 'completed', output: 'ok', threadId: 'terminal-h-completed-thread' }]);
    const stopped = await registry.createJob([{ agentId: 'worker', label: 'stopped', prompt: 'x', status: 'running', threadId: 'terminal-h-stopped-thread' }]);
    registry.abortJob(stopped.jobId, StopPrincipal.human(), 'test stop');
    await registry.completeJob(stopped.jobId, []);
    const failed = await registry.createJob([{ agentId: 'worker', label: 'failed', prompt: 'x', status: 'running', threadId: 'terminal-h-failed-thread' }]);
    await registry.failJob(failed.jobId, 'boom');

    const resumed: string[] = [];
    const bootRecovery = new InterruptedAgentRecoveryService(
      agentJobProvider.states,
      async(resumedJob) => { resumed.push(resumedJob.jobId) },
      () => {},
      2,
    );
    await bootRecovery.recover();

    expect(resumed).not.toContain(completed.jobId);
    expect(resumed).not.toContain(stopped.jobId);
    expect(resumed).not.toContain(failed.jobId);
    expect((await agentJobProvider.jobs.job(completed.jobId))?.status).toBe('completed');
    expect((await agentJobProvider.jobs.job(stopped.jobId))?.status).toBe('stopped');
    expect((await agentJobProvider.jobs.job(failed.jobId))?.status).toBe('failed');
  });
  it('i) refuses a manager contract while queued, running, or parked children remain', async() => {
    // risk: accepting a manager's final contract while it still owns live
    // children makes its thread terminal, so their later results can never
    // wake the manager that is responsible for integrating them.
    const managerThreadId = 'return-i-manager-thread';
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId: managerThreadId, depth: 1 }],
      'sulla-desktop', 'return-i-root-thread',
    );
    const firstChild = await registry.createJob(
      [
        { agentId: 'codex-sol-worker', label: 'worker-a', prompt: 'build a', status: 'running', threadId: 'return-i-child-a', depth: 2 },
        { agentId: 'codex-sol-worker', label: 'worker-q', prompt: 'build q', status: 'queued', threadId: 'return-i-child-q', depth: 2 },
        { agentId: 'codex-sol-worker', label: 'worker-done', prompt: 'done', status: 'completed', threadId: 'return-i-child-done', depth: 2 },
      ],
      'coding-manager', managerThreadId,
    );
    const secondChild = await registry.createJob(
      [{ agentId: 'codex-sol-worker', label: 'worker-b', prompt: 'build b', status: 'parked', threadId: 'return-i-child-b', depth: 2 }],
      'coding-manager', managerThreadId,
    );

    const worker = new ReturnResultHarness();
    const refused = await worker.runHarness(managerThreadId, { status: 'completed', summary: 'PARKED', output: {} });

    expect(refused).toEqual({
      successBoolean: false,
      responseString: 'you have 3 running children; park by ending your turn, or stop them first',
    });
    expect((await registry.getJob(manager.jobId))?.tasks[0].returnedAt).toBeUndefined();

    registry.abortJob(firstChild.jobId, StopPrincipal.system('ParkedManagerWakeLifecycle'), 'clear child before manager contract');
    registry.abortJob(secondChild.jobId, StopPrincipal.system('ParkedManagerWakeLifecycle'), 'clear child before manager contract');
    const accepted = await worker.runHarness(managerThreadId, { status: 'completed', summary: 'done', output: {} });
    expect(accepted.successBoolean).toBe(true);
  });

  it('j) redirects a late child result to the finished manager parent without resurrecting the manager', async() => {
    // risk: a child settling after its manager finished either silently drops
    // its result or wakes the terminal manager and duplicates its final turn.
    const managerThreadId = 'orphan-j-manager-thread';
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId: managerThreadId, depth: 1 }],
      'sulla-desktop', 'orphan-j-root-thread',
    );
    const child = await registry.createJob(
      [{ agentId: 'codex-sol-worker', label: 'late worker', prompt: 'build', status: 'running', threadId: 'orphan-j-child-thread', depth: 2 }],
      'coding-manager', managerThreadId,
    );
    await registry.completeJob(manager.jobId, [{ label: 'manager', status: 'completed', output: 'finished early', threadId: managerThreadId }]);

    const results = [{ label: 'late worker', status: 'completed' as const, output: 'late result', threadId: 'orphan-j-child-thread' }];
    await registry.completeJob(child.jobId, results);
    expect(await jobDelivery.deliverJobCompletion(await registry.getJob(child.jobId) as any, results)).toBe(true);

    expect((await registry.getJob(manager.jobId))?.status).toBe('completed');
    expect(inbox.takeAgentCompletions('coding-manager', managerThreadId)).toEqual([]);
    const rootNotices = inbox.takeAgentCompletions('sulla-desktop', 'orphan-j-root-thread');
    expect(rootNotices).toHaveLength(1);
    expect(rootNotices[0]).toMatchObject({ jobId: child.jobId, failureReason: expect.stringContaining('orphaned child result') });
    const durableManager = await agentJobProvider.jobs.job(manager.jobId);
    expect(durableManager?.orphanedChildNotices).toEqual([
      expect.objectContaining({ childJobId: child.jobId, taskIndex: 0, managerStatus: 'completed', results }),
    ]);

    // Recovery/retry is idempotent: no duplicate durable notice and no second
    // manager turn is ever eligible for rehydration.
    await jobDelivery.deliverJobCompletion(await registry.getJob(child.jobId) as any, results);
    expect((await agentJobProvider.jobs.job(manager.jobId))?.orphanedChildNotices).toHaveLength(1);
  });

  it('k) records a late child result durably when the finished manager is a top-level chat', async() => {
    // risk: there is no higher parent to notify, so a late result disappears
    // unless check_agent_jobs can surface a durable notice on the manager job.
    const managerThreadId = 'orphan-k-top-level-thread';
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'top manager', prompt: 'own epic', status: 'running', threadId: managerThreadId, depth: 1 }],
      'sulla-desktop', undefined,
    );
    const child = await registry.createJob(
      [{ agentId: 'codex-sol-worker', label: 'late worker', prompt: 'build', status: 'running', threadId: 'orphan-k-child-thread', depth: 2 }],
      'coding-manager', managerThreadId,
    );
    await registry.completeJob(manager.jobId, [{ label: 'top manager', status: 'completed', output: 'done', threadId: managerThreadId }]);
    const results = [{ label: 'late worker', status: 'error' as const, output: 'failed late', threadId: 'orphan-k-child-thread' }];
    await registry.completeJob(child.jobId, results);

    expect(await jobDelivery.deliverJobCompletion(await registry.getJob(child.jobId) as any, results)).toBe(true);
    expect(inbox.takeAgentCompletions('coding-manager', managerThreadId)).toEqual([]);
    expect((await agentJobProvider.jobs.job(manager.jobId))?.orphanedChildNotices).toEqual([
      expect.objectContaining({ childJobId: child.jobId, managerStatus: 'completed', results }),
    ]);
  });

  it('l) exposes parked status and child count in both parent inspection surfaces', async() => {
    // risk: a healthy parked manager looks completed or dead to its parent,
    // causing an unnecessary relaunch and duplicate ownership of the epic.
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId: 'view-l-manager-thread', depth: 1 }],
      'sulla-desktop', 'view-l-root-thread',
    );
    await registry.parkJobTask(manager.jobId, 0, 2);

    const check = new CheckAgentJobsHarness();
    const response = await check.runHarness({ jobId: manager.jobId });
    expect(response.successBoolean).toBe(true);
    const detail = JSON.parse(response.responseString!);
    expect(detail).toMatchObject({ status: 'parked', waitingOnChildren: 2, tasks: [{ status: 'parked' }] });
    expect(await buildSubagentDirectoryContext('view-l-root-thread')).toContain('parked, waiting on 2 children');
  });

  it('m) wakes a parked manager with a failed child contract instead of silently dropping it', async() => {
    // risk: only successful child contracts wake the manager, leaving failed
    // work invisible and the fleet parked forever.
    const managerThreadId = 'failure-m-manager-thread';
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId: managerThreadId, depth: 1 }],
      'sulla-desktop', 'failure-m-root-thread',
    );
    await registry.parkJobTask(manager.jobId, 0, 1);
    const child = await registry.createJob(
      [{ agentId: 'codex-sol-worker', label: 'failed worker', prompt: 'build', status: 'running', threadId: 'failure-m-child-thread', depth: 2 }],
      'coding-manager', managerThreadId,
    );
    const results = [{ label: 'failed worker', status: 'error' as const, output: 'provider failed', threadId: 'failure-m-child-thread' }];
    await registry.completeJob(child.jobId, results);

    expect(await jobDelivery.deliverJobCompletion(await registry.getJob(child.jobId) as any, results)).toBe(true);
    expect(inbox.takeAgentCompletions('coding-manager', managerThreadId)).toEqual([
      expect.objectContaining({ jobId: child.jobId, results, failureReason: undefined }),
    ]);
    expect((await registry.getJob(manager.jobId))?.status).toBe('parked');
  });

  it('p) one task erroring does not strand a parked sibling manager: the job stays wakeable until every task settles', async() => {
    // risk: a sibling's error rolled the whole job to 'failed' (terminal), so a healthy
    // parked manager in the same job could never be woken or messaged again (2026-11-14 incident).
    const managerThreadId = 'rollup-o-manager-thread';
    const job = await registry.createJob(
      [
        { agentId: 'codex-sol-worker', label: 'billing', prompt: 'build', status: 'running', threadId: 'rollup-o-billing-thread', depth: 1 },
        { agentId: 'coding-manager', label: 'qbo manager', prompt: 'own epic', status: 'running', threadId: managerThreadId, depth: 1 },
      ],
      'sulla-desktop', 'rollup-o-root-thread',
    );
    await registry.parkJobTask(job.jobId, 1, 1);
    await registry.recordTaskCompletion(job.jobId, 0, { label: 'billing', status: 'error', output: 'container secrets failed', threadId: 'rollup-o-billing-thread' });

    expect((await registry.getJob(job.jobId))?.status).toBe('parked');
    const rehydrator = new ParkedAgentRehydrator(agentJobProvider.jobs, definitions, registry.failJob, () => {});
    expect(await rehydrator.resolve(managerThreadId)).not.toBeNull();

    // Once the manager settles too, the earlier error makes the job failed (terminal) as before.
    await registry.recordTaskCompletion(job.jobId, 1, { label: 'qbo manager', status: 'completed', output: 'done', threadId: managerThreadId });
    expect((await registry.getJob(job.jobId))?.status).toBe('failed');
  });

  it('n) atomically deduplicates concurrent orphan delivery for a later task', async() => {
    // risk: two recovery/live settlement paths race their orphan check and
    // both wake the higher parent with the same irreversible result.
    const managerThreadId = 'orphan-n-manager-thread';
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId: managerThreadId, depth: 1 }],
      'sulla-desktop', 'orphan-n-root-thread',
    );
    const child = await registry.createJob(
      [
        { agentId: 'codex-sol-worker', label: 'earlier', prompt: 'first', status: 'completed', threadId: 'orphan-n-child-0', depth: 2 },
        { agentId: 'codex-sol-worker', label: 'middle', prompt: 'second', status: 'completed', threadId: 'orphan-n-child-1', depth: 2 },
        { agentId: 'codex-sol-worker', label: 'late', prompt: 'third', status: 'running', threadId: 'orphan-n-child-2', depth: 2 },
      ],
      'coding-manager', managerThreadId,
    );
    await registry.completeJob(manager.jobId, [{ label: 'manager', status: 'completed', output: 'done', threadId: managerThreadId }]);
    const results = [{ label: 'late', status: 'completed' as const, output: 'late result', threadId: 'orphan-n-child-2' }];
    await registry.completeJob(child.jobId, results);
    const settled = await registry.getJob(child.jobId) as any;

    expect(await Promise.all([
      jobDelivery.deliverJobCompletion(settled, results, 2),
      jobDelivery.deliverJobCompletion(settled, results, 2),
    ])).toEqual([true, true]);

    expect(inbox.takeAgentCompletions('sulla-desktop', 'orphan-n-root-thread')).toHaveLength(1);
    expect((await agentJobProvider.jobs.job(manager.jobId))?.orphanedChildNotices).toEqual([
      expect.objectContaining({ childJobId: child.jobId, taskIndex: 2 }),
    ]);
  });

  it('o) preserves simultaneous child results and an orchestrator message for one parked-manager turn', async() => {
    // risk: same-boundary inputs overwrite each other or schedule duplicate
    // turns, making a manager miss either worker output or new direction.
    const managerThreadId = 'boundary-o-manager-thread';
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own', status: 'running', threadId: managerThreadId, depth: 1 }],
      'sulla-desktop', 'boundary-o-root-thread',
    );
    await registry.parkJobTask(manager.jobId, 0, 2);
    const children = await Promise.all(['a', 'b'].map(suffix => registry.createJob(
      [{ agentId: 'codex-sol-worker', label: `worker-${ suffix }`, prompt: 'build', status: 'running', threadId: `boundary-o-child-${ suffix }`, depth: 2 }],
      'coding-manager', managerThreadId,
    )));
    const results = children.map((child, index) => [{ label: `worker-${ index }`, status: 'completed' as const, output: `result-${ index }`, threadId: child.tasks[0].threadId! }]);
    await Promise.all(children.map((child, index) => registry.completeJob(child.jobId, results[index])));

    const [, , message] = await Promise.all([
      jobDelivery.deliverJobCompletion(await registry.getJob(children[0].jobId) as any, results[0]),
      jobDelivery.deliverJobCompletion(await registry.getJob(children[1].jobId) as any, results[1]),
      sendJobMessage({ jobId: manager.jobId, message: 'also include the release note' }),
    ]);

    expect(message.successBoolean).toBe(true);
    expect(inbox.takeAgentCompletions('coding-manager', managerThreadId).map(entry => entry.jobId).sort())
      .toEqual(children.map(child => child.jobId).sort());
    expect(await messaging.AgentJobMessagingModel.pendingMessagesForThread(managerThreadId)).toHaveLength(1);
    expect(wakeParkedAgent).toHaveBeenCalledTimes(1);
  });

  // Story: A parked manager handles ten children finishing together without launching a burst of manager turns or containers
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W6
  // Catches: simultaneous durable results being dropped, duplicated, routed to the wrong parent, or requesting one wake per child
  it('coalesces ten simultaneous durable child completions into one parent wake', async() => {
    const managerThreadId = 'burst-w6-manager-thread';
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own', status: 'running', threadId: managerThreadId, depth: 1 }],
      'sulla-desktop', 'burst-w6-root-thread',
    );
    await registry.parkJobTask(manager.jobId, 0, 10);

    const children = await Promise.all(Array.from({ length: 10 }, async(_, index) => registry.createJob(
      [{ agentId: 'codex-sol-worker', label: `worker-${ index }`, prompt: 'build', status: 'running', threadId: `burst-w6-child-${ index }`, depth: 2 }],
      'coding-manager', managerThreadId,
    )));
    const results = children.map((child, index) => [{
      label: `worker-${ index }`, status: 'completed' as const, output: `result-${ index }`, threadId: child.tasks[0].threadId!,
    }]);
    await Promise.all(children.map((child, index) => registry.completeJob(child.jobId, results[index])));

    await Promise.all(children.map(async(child, index) =>
      jobDelivery.deliverJobCompletion(await registry.getJob(child.jobId) as any, results[index])));

    const delivered = inbox.takeAgentCompletions('coding-manager', managerThreadId);
    expect(delivered).toHaveLength(10);
    expect(delivered.map(entry => entry.jobId).sort()).toEqual(children.map(child => child.jobId).sort());
    expect(new Set(delivered.map(entry => entry.results[0].output))).toEqual(new Set(results.map(result => result[0].output)));
    expect(wakeParkedAgent).toHaveBeenCalledTimes(1);
  });

  // Story: A parked manager handles ten children finishing together without losing a late result or launching a burst of turns
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W6
  // Catches: a completion hint arriving during a failed batch attaching to the old flight and never receiving a retry
  it('retries a pending completion hint when the active batch fails', async() => {
    const actual = await vi.importActual<typeof import('../../../services/BackendGraphWebSocketService')>(
      '../../../services/BackendGraphWebSocketService',
    );
    const service = Object.create(actual.BackendGraphWebSocketService.prototype) as any;
    service.completionWakeFlights = new Map();
    service.recoveryAbort = new AbortController();
    let attempts = 0;
    service.dispatchCompletionWakeBatch = vi.fn(async() => {
      attempts++;
      if (attempts === 1) {
        void service.handleCompletionWake('coding-manager', 'manager-thread');
        throw new Error('first batch failed');
      }
    });

    await expect(service.handleCompletionWake('coding-manager', 'manager-thread')).resolves.toBeUndefined();

    expect(service.dispatchCompletionWakeBatch).toHaveBeenCalledTimes(2);
    expect(service.completionWakeFlights).toHaveProperty('size', 0);
  });


  // Story: Worker results handed to a live manager are delivered once, never as an empty steer, and remain durably claimed until consumption
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W2/W4/W7
  // Catches: a successful parked-to-active handoff being treated as a failed dispatch, requeued, and replayed after an empty split steer
  it('keeps a two-result active handoff claimed without an empty or duplicate replay', async() => {
    const actual = await vi.importActual<typeof import('../../../services/BackendGraphWebSocketService')>(
      '../../../services/BackendGraphWebSocketService',
    );
    const parkedModule = await import('../../../services/ParkedAgentRehydrator');
    const channel = 'coding-manager';
    const threadId = 'active-handoff-manager-thread';
    const entries = [0, 1].map(index => ({
      jobId: `active-handoff-child-${ index }`, taskIndex: index,
      results: [{ label: `worker-${ index }`, status: 'completed' as const, output: `result-${ index }`, threadId: `worker-${ index }-thread` }],
    }));
    for (const entry of entries) inbox.enqueueAgentCompletion(channel, threadId, entry);

    const service = Object.create(actual.BackendGraphWebSocketService.prototype) as any;
    service.recoveryAbort = new AbortController();
    service.completionWakeFlights = new Map();
    service.activeAborts = new Map();
    service.delegatedCompletionHandoff = { deliver: vi.fn(async() => false) };
    service.dispatchToAgent = vi.fn(async(
      _channel: string, _trigger: string, content: string, _thread: string,
      _workflow: unknown, _agent: unknown, _source: unknown, metadata: Record<string, any>,
    ) => {
      // The external handoff contract is a non-empty completion batch even when
      // the dispatcher renders it from metadata rather than the content slot.
      expect(content || inbox.formatCompletionBatch(metadata.completionEntries)).not.toBe('');
      expect(metadata.completionEntries).toHaveLength(2);
      return 'deferred'; // active owner accepted the handoff while parked dispatch was yielding
    });
    const terminal = vi.spyOn(parkedModule.parkedAgentRehydrator, 'isTerminalDelegatedThread').mockResolvedValue(false);
    const resolve = vi.spyOn(parkedModule.parkedAgentRehydrator, 'resolve').mockResolvedValue({ agentId: 'coding-manager' } as any);

    try {
      await service.dispatchCompletionWakeBatch(channel, threadId, { pending: false, acknowledgedKeys: new Set() });
      expect(service.dispatchToAgent).toHaveBeenCalledTimes(1);
      expect(inbox.takeAgentCompletions(channel, threadId)).toEqual([]);
    } finally {
      terminal.mockRestore();
      resolve.mockRestore();
    }
  });

  // Story: A result arriving while a newly woken manager turn is running reaches that live turn instead of waiting for it to finish
  // Asked: 2026-12-14 · Source: MESSAGE-WAKE-BRIEF.md W2/W4/W7
  // Catches: the completion flight awaiting the whole first graph turn and postponing a later result until after settlement
  it('steers a later completion before the newly woken graph turn settles', async() => {
    const actual = await vi.importActual<typeof import('../../../services/BackendGraphWebSocketService')>(
      '../../../services/BackendGraphWebSocketService',
    );
    const parkedModule = await import('../../../services/ParkedAgentRehydrator');
    const channel = 'coding-manager';
    const threadId = 'mid-turn-result-manager-thread';
    const first = { jobId: 'mid-turn-child-first', taskIndex: 0, results: [{ label: 'first', status: 'completed' as const, output: 'first', threadId: 'first-thread' }] };
    const later = { jobId: 'mid-turn-child-later', taskIndex: 1, results: [{ label: 'later', status: 'completed' as const, output: 'later', threadId: 'later-thread' }] };
    inbox.enqueueAgentCompletion(channel, threadId, first);

    const service = Object.create(actual.BackendGraphWebSocketService.prototype) as any;
    service.recoveryAbort = new AbortController();
    service.completionWakeFlights = new Map();
    service.activeAborts = new Map();
    service.delegatedCompletionHandoff = { deliver: vi.fn(async() => false) };
    let graphStarted = false;
    let settleFirst!: () => void;
    const firstTurn = new Promise<void>(resolve => { settleFirst = resolve; });
    service.hasActiveRun = vi.fn(() => graphStarted);
    service.injectActiveParentInput = vi.fn(() => true);
    service.dispatchToAgent = vi.fn(async() => {
      graphStarted = true;
      await firstTurn;
      return 'accepted';
    });
    const terminal = vi.spyOn(parkedModule.parkedAgentRehydrator, 'isTerminalDelegatedThread').mockResolvedValue(false);
    const resolve = vi.spyOn(parkedModule.parkedAgentRehydrator, 'resolve').mockResolvedValue({ agentId: 'coding-manager' } as any);

    const firstDrain = service.handleCompletionWake(channel, threadId);
    try {
      while (!graphStarted) await Promise.resolve();
      inbox.enqueueAgentCompletion(channel, threadId, later);
      void service.handleCompletionWake(channel, threadId);
      await Promise.resolve();
      await Promise.resolve();

      expect(service.injectActiveParentInput).toHaveBeenCalledWith(
        channel, threadId, 'completion', expect.any(String),
        expect.objectContaining({ completionEntries: [expect.objectContaining({ jobId: later.jobId })] }),
        expect.any(Array), expect.any(Array), expect.any(Map),
      );
    } finally {
      settleFirst();
      await firstDrain;
      terminal.mockRestore();
      resolve.mockRestore();
    }
  });

});
