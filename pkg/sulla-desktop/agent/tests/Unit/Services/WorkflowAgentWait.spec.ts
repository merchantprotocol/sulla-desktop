// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let DesktopAgentLauncher: typeof import('../../../../../../services/sulla-workflows/src/toolClient.js').DesktopAgentLauncher;
type WorkflowToolInvoker = import('../../../../../../services/sulla-workflows/src/toolClient.js').WorkflowToolInvoker;

beforeAll(async() => {
  vi.stubEnv('SULLA_WORKFLOW_ROLE', 'runner');
  const client = await import('../../../../../../services/sulla-workflows/src/toolClient.js');
  DesktopAgentLauncher = client.DesktopAgentLauncher;
});
afterAll(() => vi.unstubAllEnvs());

class LongRunningWorkflowAgentTools {
  polls = 0;

  constructor(
    private readonly elapsed: () => number,
    private readonly completionStatus: 'completed' | 'failed' | 'stopped' = 'completed',
  ) {}

  async call(tool: string): Promise<any> {
    // S3b #4688: qualified names; a best-effort stop on park/timeout is not a poll.
    if (tool === 'meta/spawn_agent') return { jobId: 'workflow-agent-job' };
    if (tool === 'agents/stop_agent_job') return { stopped: true };
    this.polls++;
    if (this.completionStatus !== 'completed') {
      return { jobId: 'workflow-agent-job', status: this.completionStatus, error: 'fixture failure' };
    }
    return this.elapsed() >= 35 * 60_000
      ? { jobId: 'workflow-agent-job', status: 'completed', result: { output: 'finished after 35 minutes' }, threadId: 'fixture-thread' }
      : { jobId: 'workflow-agent-job', status: 'running' };
  }
}

class WorkflowAgentSnapshotTools {
  polls = 0;

  constructor(private readonly snapshot: unknown) {}

  async call(tool: string): Promise<any> {
    // S3b #4688: qualified names; a best-effort stop on park/timeout is not a poll.
    if (tool === 'meta/spawn_agent') return { jobId: 'workflow-agent-job' };
    if (tool === 'agents/stop_agent_job') return { stopped: true };
    this.polls++;
    return this.snapshot;
  }
}

describe('workflow agent wait', () => {
  afterEach(() => vi.restoreAllMocks());

  it('waits through a 35-minute agent run and returns its result', async() => {
    // risk: availability — a long-running workflow agent must not be failed by an elapsed-time cutoff.
    let elapsedMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => elapsedMs);
    const tools = new LongRunningWorkflowAgentTools(() => elapsedMs);
    const launcher = new DesktopAgentLauncher(tools, async(milliseconds) => { elapsedMs += milliseconds; });

    await expect(launcher.run('researcher', 'Long task', 'Long agent node')).resolves.toEqual({
      output: 'finished after 35 minutes',
      threadId: 'fixture-thread',
    });
    expect(elapsedMs).toBeGreaterThanOrEqual(35 * 60_000);
  });

  it('still returns agent failures instead of polling forever', async() => {
    // risk: availability — a genuinely failed agent must settle the workflow step promptly.
    const tools = new LongRunningWorkflowAgentTools(() => 0, 'failed');
    const launcher = new DesktopAgentLauncher(tools, async() => {});

    await expect(launcher.run('researcher', 'Fail this task', 'Failing node')).rejects.toThrow('Agent Failing node ended failed: fixture failure');
    expect(tools.polls).toBe(1);
  });

  it.each([
    ['explicit check_agent_jobs not-found response', 'Job "workflow-agent-job" not found. It may not exist or may have been explicitly pruned.'],
    ['empty async-job response', 'No active or recent async agent jobs.'],
    ['a snapshot containing only a different job', { count: 1, jobs: [{ jobId: 'different-job', status: 'completed' }] }],
  ])('fails promptly when check_agent_jobs has no record for this job (%s)', async(_caseName, snapshot) => {
    // risk: availability — a missing or pruned job must fail its workflow step rather than poll forever.
    const tools = new WorkflowAgentSnapshotTools(snapshot);
    const wait = vi.fn(async() => { throw new Error('unexpected extra poll'); });
    const launcher = new DesktopAgentLauncher(tools, wait);

    await expect(launcher.run('researcher', 'Missing task', 'Missing node'))
      .rejects.toThrow('Agent Missing node job workflow-agent-job was not found');
    expect(tools.polls).toBe(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it('settles a returned job status instead of polling forever', async() => {
    // risk: availability — a returned contract is terminal even when the read uses the legacy returned status.
    const tools = new WorkflowAgentSnapshotTools({
      jobId: 'workflow-agent-job',
      status: 'returned',
      result: { output: 'returned contract output' },
    });
    const wait = vi.fn(async() => { throw new Error('unexpected extra poll'); });
    const launcher = new DesktopAgentLauncher(tools, wait);

    await expect(launcher.run('researcher', 'Return this task', 'Returned node')).resolves.toMatchObject({
      output: 'returned contract output',
    });
    expect(tools.polls).toBe(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it('accepts a status-only response from a single-job lookup', async() => {
    // risk: availability — a direct by-id record without an echoed id must not be misclassified as missing.
    const tools = new WorkflowAgentSnapshotTools({ status: 'completed', result: { output: 'direct lookup output' } });
    const wait = vi.fn(async() => { throw new Error('unexpected extra poll'); });
    const launcher = new DesktopAgentLauncher(tools, wait);

    await expect(launcher.run('researcher', 'Complete this task', 'Direct lookup node')).resolves.toMatchObject({
      output: 'direct lookup output',
    });
    expect(tools.polls).toBe(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it('keeps polling when the task looks done but the job is running with no results, and never stores the snapshot', async() => {
    // risk: data accuracy — S3a #4679: the presentation task status is not an outcome; the raw
    // FleetJobView ({jobId, tasks, results:[]}) must never become the workflow node output.
    const snapshots = [
      { jobId: 'workflow-agent-job', status: 'running', results: [], tasks: [{ taskIndex: 0, status: 'done', lifecycleStatus: 'running' }] },
      {
        jobId: 'workflow-agent-job', status: 'completed',
        results: [{ status: 'completed', output: 'settled output', threadId: 'fixture-task-thread' }],
        tasks: [{ taskIndex: 0, status: 'done', lifecycleStatus: 'completed', completion: { status: 'completed', output: 'settled output', threadId: 'fixture-task-thread' } }],
      },
    ];
    let polls = 0;
    const tools = { call: async(tool: string) => (tool === 'meta/spawn_agent' ? { jobId: 'workflow-agent-job' } : tool === 'agents/stop_agent_job' ? { stopped: true } : snapshots[Math.min(polls++, 1)]) };
    const wait = vi.fn(async() => {});
    const launcher = new DesktopAgentLauncher(tools, wait);

    const result = await launcher.run('researcher', 'Finish this task', 'Finished node');
    expect(result).toEqual({ output: 'settled output', threadId: 'fixture-task-thread' });
    expect(polls).toBe(2);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result.output)).not.toContain('results');
  });

  it('settles on a durable task completion when the job rollup has not updated yet', async() => {
    // risk: availability — a task.completion record is authoritative, so the step does not wait on a stale rollup.
    const tools = new WorkflowAgentSnapshotTools({
      jobId: 'workflow-agent-job',
      status: 'running',
      tasks: [{
        status: 'completed',
        completion: { status: 'completed', output: 'task completion output', threadId: 'fixture-task-thread' },
      }],
    });
    const wait = vi.fn(async() => { throw new Error('unexpected extra poll'); });
    const launcher = new DesktopAgentLauncher(tools, wait);

    await expect(launcher.run('researcher', 'Finish this task', 'Finished node')).resolves.toMatchObject({
      output: 'task completion output',
      threadId: 'fixture-task-thread',
    });
    expect(tools.polls).toBe(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([
    ['failed', { status: 'error', result: { status: 'failed', summary: 'DB down' } }, 'failed', 'DB down'],
    ['blocked', { status: 'blocked', result: { status: 'blocked', summary: 'Need creds' } }, 'completed', 'Need creds'],
  ])('throws on a %s contract instead of recording success', async(_name, completion, jobStatus, text) => {
    // risk: data accuracy — failed/blocked returns used to be stored as a successful step.
    const tools = new WorkflowAgentSnapshotTools({ jobId: 'workflow-agent-job', status: jobStatus, results: [completion], tasks: [{ taskIndex: 0, completion }] });
    const launcher = new DesktopAgentLauncher(tools, async() => {});

    await expect(launcher.run('researcher', 'Task', 'Contract node')).rejects.toMatchObject({ name: 'AgentStepFailed', message: expect.stringContaining(text) });
  });

  it('fails fast when the job is parked on a provider quota', async() => {
    // risk: availability — a 76h quota park must fail the step on the first poll, not wait.
    const tools = new WorkflowAgentSnapshotTools({
      jobId: 'workflow-agent-job', status: 'parked',
      tasks: [{ taskIndex: 0, lifecycleStatus: 'parked', providerQuotaWaitActive: true, wakeAt: new Date(Date.now() + 76 * 3_600_000).toISOString() }],
    });
    const wait = vi.fn(async() => { throw new Error('unexpected extra poll'); });
    const launcher = new DesktopAgentLauncher(tools, wait);

    await expect(launcher.run('researcher', 'Task', 'Quota node')).rejects.toMatchObject({ name: 'AgentStepQuotaExhausted', providerQuotaWaitActive: true });
    expect(tools.polls).toBe(1);
    expect(wait).not.toHaveBeenCalled();
  });
});
