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
    if (tool === 'spawn_agent') return { jobId: 'workflow-agent-job' };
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
    if (tool === 'spawn_agent') return { jobId: 'workflow-agent-job' };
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

  it('settles on a terminal task status when the job rollup has not updated yet', async() => {
    // risk: availability — a finished agent task must not leave a workflow waiting on a stale job-level status.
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
});
