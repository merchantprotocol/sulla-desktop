// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: a workflow agent step fails fast when Desktop parks its job on a provider quota (S4 projection + S3a extractor)
// Asked: 2026-12-28 · Source: Workflow Engine Stability S4 precision fixes · PR #4690
// Catches: check_agent_jobs dropping a parked task's waitReason (so the workflow service polls a 76h quota park),
//          and the quota-wait marker leaking the account reference.

import '../../Support/TestHomeEnv';
import { describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
import { AgentFleetProjectionService } from '../../../app/Services/AgentFleetProjectionService';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';
import { CheckAgentJobsWorker } from '../../../tools/agents/check_agent_jobs';

import { AgentJobOutcomeExtractor, AgentStepQuotaExhausted } from '../../../../../../services/sulla-workflows/src/AgentJobOutcomeExtractor.js';
import { DesktopAgentLauncher } from '../../../../../../services/sulla-workflows/src/toolClient.js';

const NOW = Date.parse('2026-12-28T08:00:00.000Z');
const WAKE = NOW + 76 * 3_600_000;
const QUOTA_REASON = 'Waiting for Claude quota reset at 12:00 PM [quota-wait provider=claude account=acct-hash-1234]';

class FleetStateReader {
  constructor(private readonly values: AgentJob[]) {}
  async jobs() { return this.values }
  async jobsForProjection() { return this.values }
  async list() { return this.values }
  async descendants() { return [] }
  async job(jobId: string) { return this.values.find(value => value.jobId === jobId) }
  async jobForPresentation(jobId: string) { return this.job(jobId) }
}
class FleetTelemetryReader {
  async telemetryForJob() { return {} }
  async latestTelemetryForJobs() { return {} }
}
class FleetTitleReader {
  async titlesForThreadIds(ids: string[]) { return Object.fromEntries(ids.map(id => [id, id])) }
}
class CheckAgentJobsHarness extends CheckAgentJobsWorker {
  callValidated(input: unknown) { return this._validatedCall(input) }
}

function fleetJob(taskOverrides: Partial<AgentJobTask>): AgentJob {
  const task = { agentId: 'researcher', label: 'Health', prompt: 'work', status: 'parked', threadId: 'worker-thread', wakeAt: WAKE, waitReason: QUOTA_REASON, ...taskOverrides } as AgentJobTask;
  return { jobId: 'j1', parentThreadId: 'root', parentAgentId: 'sulla', tasks: [task], createdAt: NOW - 60_000, status: 'running', finishedAt: null, taskCount: 1, results: [] } as AgentJob;
}

/** The real check_agent_jobs FleetJobView JSON for `job`. */
async function checkAgentJobs(job: AgentJob): Promise<any> {
  const fleet = new AgentFleetProjectionService(new FleetStateReader([job]) as any, new FleetTelemetryReader(), new FleetTitleReader() as any, () => NOW);
  const response = await new CheckAgentJobsHarness(fleet).callValidated({ jobId: 'j1' });
  return JSON.parse(response.responseString);
}

describe('FleetTaskView.waitReason → workflow agent step (S4 #4690)', () => {
  // risk: secrets / privacy — the account reference never leaves Desktop in the fleet view.
  it('projects the wait reason of a parked task without the account reference', async() => {
    const view = await checkAgentJobs(fleetJob({}));

    expect(view.tasks[0].waitReason).toBe('Waiting for Claude quota reset at 12:00 PM [quota-wait provider=claude]');
    expect(JSON.stringify(view)).not.toContain('acct-hash-1234');
  });

  it('omits the wait reason once the task is no longer parked', async() => {
    const view = await checkAgentJobs(fleetJob({ status: 'running' }));

    expect(view.tasks[0]).not.toHaveProperty('waitReason');
  });

  // risk: availability / cost — the real FleetJobView makes the extractor and launcher fail fast with the quota error.
  it('lets AgentJobOutcomeExtractor and DesktopAgentLauncher fail fast with AgentStepQuotaExhausted', async() => {
    const view = await checkAgentJobs(fleetJob({}));
    const outcomes = new AgentJobOutcomeExtractor({ now: () => NOW });

    expect(outcomes.inspect(view, 'j1')).toMatchObject({ state: 'parked', quota: true, providerId: 'claude' });

    const stopped: unknown[] = [];
    const tools = {
      call: async(tool: string, input: Record<string, unknown>) => {
        if (tool === 'meta/spawn_agent') return { jobId: 'j1' };
        if (tool === 'agents/stop_agent_job') { stopped.push(input); return { stopped: true } }
        return view;
      },
    };
    const wait = vi.fn(async() => undefined);
    const launcher = new DesktopAgentLauncher(tools, wait, outcomes, { now: () => NOW });

    const error = await launcher.run('researcher', 'check', 'Health').catch(caught => caught);
    expect(error).toBeInstanceOf(AgentStepQuotaExhausted);
    expect(error.message).toContain('provider quota exhausted');
    expect(wait).not.toHaveBeenCalled();
    expect(stopped).toEqual([{ jobId: 'j1' }]);
  });
});
