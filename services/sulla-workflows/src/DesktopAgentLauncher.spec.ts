// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: a workflow agent step settles only on the job's authoritative outcome (W1 launcher, S3a)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W1 · PR #4679
// Catches: the raw FleetJobView (`results:[]`, `tasks`, `jobId`) stored as node output when the presentation
//          task status says "done" before the job settles; failed/blocked contracts recorded as success; a
//          76h quota park polled for 76 hours instead of failing fast.

import { describe, expect, it, vi } from 'vitest';

import { AgentJobOutcomeExtractor, AgentStepFailed, AgentStepQuotaExhausted } from './AgentJobOutcomeExtractor.js';
import { DesktopAgentLauncher, WorkflowToolCallFailure, type WorkflowToolInvoker } from './toolClient.js';

const NOW = Date.parse('2026-12-28T08:00:00.000Z');
const HOUR = 3_600_000;

/**
 * Fake Desktop tool API: meta/spawn_agent returns job j1, agents/check_agent_jobs replays a scripted
 * sequence, agents/stop_agent_job is recorded (S3b #4688 qualified names).
 */
class ScriptedAgentJobs implements WorkflowToolInvoker {
  readonly spawned: Record<string, unknown>[] = [];
  readonly stopped: Record<string, unknown>[] = [];
  polls = 0;

  constructor(private readonly snapshots: (unknown | (() => unknown))[], private readonly stopError?: Error) {}

  async call(tool: string, input: Record<string, unknown>): Promise<any> {
    if (tool === 'meta/spawn_agent') {
      this.spawned.push(input);
      return { mode: 'async', jobId: 'j1' };
    }
    if (tool === 'agents/stop_agent_job') {
      this.stopped.push(input);
      if (this.stopError) throw this.stopError;
      return { stopped: true };
    }
    if (tool !== 'agents/check_agent_jobs') throw new Error(`unexpected tool ${ tool }`);
    const next = this.snapshots[Math.min(this.polls, this.snapshots.length - 1)];
    this.polls++;
    return typeof next === 'function' ? (next as () => unknown)() : next;
  }
}

class LauncherHarness {
  clock = NOW;
  readonly wait = vi.fn(async(ms: number) => { this.clock += ms });
  readonly tools: ScriptedAgentJobs;
  readonly launcher: DesktopAgentLauncher;

  constructor(snapshots: (unknown | (() => unknown))[], options: { timeoutMs?: number; pollIntervalMs?: number; stopError?: Error } = {}) {
    this.tools = new ScriptedAgentJobs(snapshots, options.stopError);
    const now = () => this.clock;
    this.launcher = new DesktopAgentLauncher(this.tools, this.wait, new AgentJobOutcomeExtractor({ now }), { now, ...options });
  }

  run(agentId = 'researcher') {
    return this.launcher.run(agentId, 'Check the budget', 'Budget');
  }
}

const completedJob = (completion: Record<string, unknown>, status = 'completed') => ({
  jobId: 'j1', status, results: [completion], tasks: [{ taskIndex: 0, status: 'done', lifecycleStatus: status, completion }],
});

describe('DesktopAgentLauncher · never settles on presentation status', () => {
  it('keeps polling while the task says done but the job is running with results:[]', async() => {
    // risk: data accuracy — the FleetJobView snapshot must never become the node output.
    const harness = new LauncherHarness([
      { jobId: 'j1', status: 'running', results: [], tasks: [{ taskIndex: 0, status: 'done', lifecycleStatus: 'running', finishedAt: '2026-12-28T08:00:01Z' }] },
      completedJob({ status: 'completed', output: 'Budget OK', threadId: 't1' }),
    ]);

    const result = await harness.run();

    expect(result).toEqual({ output: 'Budget OK', threadId: 't1' });
    expect(harness.tools.polls).toBe(2);
    const stored = JSON.stringify(result.output);
    for (const leaked of ['"results":[]', 'jobId', 'tasks', 'lifecycleStatus']) expect(stored).not.toContain(leaked);
  });

  it('keeps polling a returned-but-unsettled task and unwraps the contract output', async() => {
    // risk: data accuracy
    const harness = new LauncherHarness([
      { jobId: 'j1', status: 'running', tasks: [{ taskIndex: 0, status: 'done', returned: true, result: { status: 'completed', summary: 's', output: { total: 42 } } }] },
      completedJob({ status: 'completed', output: 's\n{"total":42}', result: { status: 'completed', summary: 's', output: { total: 42 } } }),
    ]);

    await expect(harness.run()).resolves.toMatchObject({ output: { total: 42 } });
    expect(harness.tools.polls).toBe(2);
  });

  it('settles on a durable task completion even before the job rollup updates', async() => {
    // risk: availability — task.completion is authoritative, so no stale wait.
    const harness = new LauncherHarness([
      { jobId: 'j1', status: 'running', tasks: [{ taskIndex: 0, status: 'done', completion: { status: 'completed', output: 'task output', threadId: 't2' } }] },
    ]);

    await expect(harness.run()).resolves.toEqual({ output: 'task output', threadId: 't2' });
    expect(harness.tools.polls).toBe(1);
  });
});

describe('DesktopAgentLauncher · deliverable extraction', () => {
  it.each([
    ['envelope summary when output is missing', { status: 'completed', result: { status: 'completed', summary: 'All good' } }, 'All good'],
    ['envelope summary when output is empty', { status: 'completed', result: { status: 'completed', summary: 'All good', output: '' } }, 'All good'],
    ['formatted output without a contract', { status: 'completed', output: 'final text' }, 'final text'],
    ['custom-schema object', { status: 'completed', result: { issues: [], summary: { pass: 1 } } }, { issues: [], summary: { pass: 1 } }],
    ['custom-schema {result} wrapper', { status: 'completed', result: { result: { a: 1 } } }, { a: 1 }],
  ])('returns the %s', async(_name, completion, expected) => {
    // risk: data accuracy
    await expect(new LauncherHarness([completedJob(completion)]).run()).resolves.toMatchObject({ output: expected });
  });

  it('reads a legacy direct record and fails one with no result', async() => {
    // risk: data accuracy — "completed" with nothing must not store an empty success.
    await expect(new LauncherHarness([{ status: 'completed', result: { output: 'legacy' } }]).run()).resolves.toMatchObject({ output: 'legacy' });
    await expect(new LauncherHarness([{ status: 'completed' }]).run()).rejects.toThrow(/without returning a result/);
  });

  it('drops the sulla-desktop persona selector from the spawn task', async() => {
    // risk: data accuracy — sulla-desktop is the default persona, not an agent slug.
    const harness = new LauncherHarness([completedJob({ status: 'completed', output: 'x' })]);
    await harness.run('sulla-desktop');
    expect((harness.tools.spawned[0].tasks as Record<string, unknown>[])[0]).not.toHaveProperty('agentId');
  });
});

async function harnessStops(snapshot: unknown): Promise<number> {
  const harness = new LauncherHarness([snapshot]);
  await harness.run().catch(() => undefined);
  return harness.tools.stopped.length;
}

describe('DesktopAgentLauncher · failed / blocked / stopped contracts throw', () => {
  it.each([
    ['returned failed', completedJob({ status: 'error', output: '…', result: { status: 'failed', summary: 'DB down' } }, 'failed'), 'DB down'],
    ['returned blocked', completedJob({ status: 'blocked', result: { status: 'blocked', summary: 'Need creds' } }), 'Need creds'],
    ['envelope failed inside a completed completion', completedJob({ status: 'completed', result: { status: 'failed', summary: 'x broke' } }), 'x broke'],
    ['stopped job', { jobId: 'j1', status: 'stopped', stopReason: 'user', tasks: [{ taskIndex: 0, status: 'stopped' }] }, 'stopped'],
  ])('rejects a %s with AgentStepFailed', async(_name, snapshot, text) => {
    // risk: data accuracy — a failed agent must never be recorded as a successful step.
    const error = await new LauncherHarness([snapshot]).run().catch(caught => caught);
    expect(error).toBeInstanceOf(AgentStepFailed);
    expect(error.kind).toBe('failed');
    expect(error.message).toContain(text);
    // risk: cost — an already-ended job is not stopped again.
    expect(await harnessStops(snapshot)).toBe(0);
  });
});

describe('DesktopAgentLauncher · parks', () => {
  it('fails fast on a 76h quota park without waiting', async() => {
    // risk: availability / cost — a quota-parked job must not hold the run for 76 hours.
    const harness = new LauncherHarness([{
      jobId: 'j1', status: 'parked',
      tasks: [{ taskIndex: 0, lifecycleStatus: 'parked', status: 'parked', wakeAt: new Date(NOW + 76 * HOUR).toISOString(), waitReason: 'Claude quota exhausted [quota-wait provider=anthropic account=acct1]' }],
    }]);

    const error = await harness.run().catch(caught => caught);
    expect(error).toBeInstanceOf(AgentStepQuotaExhausted);
    expect(error).toMatchObject({ providerQuotaWaitActive: true, providerId: 'anthropic', kind: 'quota' });
    expect(error.message).toMatch(/provider quota exhausted.*resets in 3d 4h/);
    expect(harness.tools.polls).toBe(1);
    expect(harness.wait).not.toHaveBeenCalled();
    // risk: cost — the abandoned Desktop job is stopped (S3b #4688), not left parked for 76h.
    expect(harness.tools.stopped).toEqual([{ jobId: 'j1' }]);
  });

  it('still rejects with the quota error when stop_agent_job itself fails', async() => {
    // risk: availability — a failed best-effort stop never masks the step's real failure.
    const harness = new LauncherHarness([{
      jobId: 'j1', status: 'parked',
      tasks: [{ taskIndex: 0, lifecycleStatus: 'parked', providerQuotaWaitActive: true }],
    }], { stopError: new Error('stop exploded') });

    const error = await harness.run().catch(caught => caught);
    expect(error).toBeInstanceOf(AgentStepQuotaExhausted);
    expect(error.message).not.toContain('stop exploded');
    expect(harness.tools.stopped).toEqual([{ jobId: 'j1' }]);
  });

  it('treats the structured quota flag without a wake time as quota', async() => {
    // risk: availability
    const error = await new LauncherHarness([{ jobId: 'j1', status: 'running', tasks: [{ taskIndex: 0, lifecycleStatus: 'parked', providerQuotaWaitActive: true }] }]).run().catch(caught => caught);
    expect(error).toBeInstanceOf(AgentStepQuotaExhausted);
    expect(error.message).toContain('unknown time');
  });

  it('keeps polling a short non-quota park', async() => {
    // risk: availability — a brief park is normal and must not fail the step.
    const harness = new LauncherHarness([
      { jobId: 'j1', status: 'parked', tasks: [{ taskIndex: 0, lifecycleStatus: 'parked', wakeAt: new Date(NOW + 5 * 60_000).toISOString(), waitReason: 'waiting for a sibling' }] },
      completedJob({ status: 'completed', output: 'resumed' }),
    ]);

    await expect(harness.run()).resolves.toMatchObject({ output: 'resumed' });
    expect(harness.tools.polls).toBe(2);
  });

  it('fails a non-quota park that wakes beyond the step deadline as parked', async() => {
    // risk: availability
    const error = await new LauncherHarness([{ jobId: 'j1', status: 'parked', tasks: [{ taskIndex: 0, lifecycleStatus: 'parked', wakeAt: new Date(NOW + 6 * HOUR).toISOString(), waitReason: 'scheduled later' }] }]).run().catch(caught => caught);
    expect(error).toBeInstanceOf(AgentStepFailed);
    expect(error).not.toBeInstanceOf(AgentStepQuotaExhausted);
    expect(error.kind).toBe('parked');
  });

  it('keeps polling a 90-minute non-quota park inside the 4h step deadline (S5 #4694)', async() => {
    // risk: availability — a routine agent that schedules a 90-minute wake must not be killed at the old 1h cut-off.
    const harness = new LauncherHarness([
      { jobId: 'j1', status: 'parked', tasks: [{ taskIndex: 0, lifecycleStatus: 'parked', status: 'parked', wakeAt: new Date(NOW + 90 * 60_000).toISOString(), waitReason: 'waiting for the nightly export' }] },
      completedJob({ status: 'completed', summary: 'Export checked', output: { rows: 12 } }),
    ]);

    await expect(harness.run()).resolves.toEqual({ output: { rows: 12 } });
    expect(harness.tools.stopped).toEqual([]);
    expect(harness.tools.polls).toBe(2);
  });

  it('fails a park that wakes after the 4h step deadline as parked and stops the job (S5 #4694)', async() => {
    // risk: availability — a park past the deadline fails the step now instead of waiting it out, and the job is stopped.
    const harness = new LauncherHarness([{ jobId: 'j1', status: 'parked', tasks: [{ taskIndex: 0, lifecycleStatus: 'parked', status: 'parked', wakeAt: new Date(NOW + 4 * HOUR + 60_000).toISOString(), waitReason: 'scheduled tomorrow' }] }]);

    const error = await harness.run().catch(caught => caught);

    expect(error).toBeInstanceOf(AgentStepFailed);
    expect(error).not.toBeInstanceOf(AgentStepQuotaExhausted);
    expect(error.kind).toBe('parked');
    expect(harness.tools.stopped).toEqual([{ jobId: 'j1' }]);
    expect(harness.tools.polls).toBe(1);
  });
});

describe('AgentJobOutcomeExtractor · park versus step deadline (S5 #4694)', () => {
  const extractor = new AgentJobOutcomeExtractor({ now: () => NOW });
  const parked = (wakeAt: number) => ({ jobId: 'j1', status: 'parked', tasks: [{ taskIndex: 0, lifecycleStatus: 'parked', wakeAt: new Date(wakeAt).toISOString(), waitReason: 'later' }] });

  // risk: availability — only a wake after the caller's deadline is terminal; the 1h fallback applies only with no deadline.
  it('judges a non-quota park against the deadline when one is given', () => {
    const deadline = NOW + 4 * HOUR;
    expect(extractor.inspect(parked(NOW + 90 * 60_000), 'j1', 0, deadline)).toEqual({ state: 'pending' });
    expect(extractor.inspect(parked(deadline + 1), 'j1', 0, deadline)).toMatchObject({ state: 'parked', quota: false });
    expect(extractor.inspect(parked(NOW + 90 * 60_000), 'j1', 0)).toMatchObject({ state: 'parked', quota: false });
  });
});

describe('DesktopAgentLauncher · timeout and missing jobs', () => {
  it('times out an always-running job after the bound', async() => {
    // risk: availability — the step fails instead of hanging the run forever.
    const harness = new LauncherHarness([{ jobId: 'j1', status: 'running', tasks: [{ taskIndex: 0, status: 'running' }] }], { timeoutMs: 10_000, pollIntervalMs: 2_000 });

    const error = await harness.run().catch(caught => caught);
    expect(error).toBeInstanceOf(AgentStepFailed);
    expect(error).toMatchObject({ kind: 'timeout' });
    // risk: cost — a timed-out job is stopped (S3b #4688).
    expect(harness.tools.stopped).toEqual([{ jobId: 'j1' }]);
    expect(harness.tools.polls).toBeGreaterThanOrEqual(5);
    expect(harness.tools.polls).toBeLessThanOrEqual(6);
  });

  it('maps a thrown "not found" lookup to a missing step and propagates other errors', async() => {
    // risk: availability
    const missing = new LauncherHarness([() => { throw new WorkflowToolCallFailure('agents/check_agent_jobs', 'Job "j1" not found. It may have been pruned.') }]);
    await expect(missing.run()).rejects.toMatchObject({ kind: 'missing' });

    const network = new LauncherHarness([() => { throw new Error('ECONNRESET') }]);
    const error = await network.run().catch(caught => caught);
    expect(error).not.toBeInstanceOf(AgentStepFailed);
    expect(error.message).toBe('ECONNRESET');
  });

  it.each([
    ['not_found status', { status: 'not_found' }],
    ['a list with only another job', { jobs: [{ jobId: 'other', status: 'completed', result: { output: 'not mine' } }] }],
  ])('fails a %s snapshot as missing', async(_name, snapshot) => {
    // risk: data accuracy — never adopt another job's output.
    await expect(new LauncherHarness([snapshot]).run()).rejects.toMatchObject({ kind: 'missing' });
  });
});
