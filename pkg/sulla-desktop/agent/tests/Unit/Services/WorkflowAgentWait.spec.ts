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
});
