// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * A finished, failed or stopped agent task never leaves a hidden Files surface running (QA path epic round 2, #5049).
 * Real AgentJobService + AgentStateService + AgentChatTabCloser over an in-memory row store; only the
 * Electron-backed FilesSurfaceService is replaced by a recorder.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const surfaces = vi.hoisted(() => ({ closed: [] as string[], fail: false, absent: false }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/services/AgentTabOpener', () => ({ sendAgentCommand: vi.fn(() => false) }));
vi.mock('@pkg/main/filesSurface/FilesSurfaceService', () => {
  const recorder = {
    closeCaller: (callerId: string) => {
      surfaces.closed.push(callerId);
      if (surfaces.fail) throw new Error('renderer already gone');
      return 1;
    },
  };
  return {
    FilesSurfaceService: {
      // Teardown must never construct the Electron-backed service (#5077); it only closes an existing one.
      getInstance: () => { throw new Error('teardown constructed FilesSurfaceService') },
      existingInstance: () => (surfaces.absent ? undefined : recorder),
    },
  };
});

import { PostgresConnection } from '@sulla/foundation/postgres';
import { SystemClock } from '@sulla/foundation';

import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { AgentJobService } from '../../../app/Services/AgentJobService';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import { JobIdGenerator } from '../../../app/Services/JobIdGenerator';
import { JobRecoveryService } from '../../../app/Services/JobRecoveryService';
import { JobRuntimeRegistry } from '../../../app/Services/JobRuntimeRegistry';
import { JobStopService } from '../../../app/Services/JobStopService';
import { JobTaskLocator } from '../../../app/Services/JobTaskLocator';
import { JobWrapUpService } from '../../../app/Services/JobWrapUpService';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

class InMemoryAgentStateStore implements AgentStateStore {
  readonly durable = new Map<string, AgentJob>();
  constructor(jobs: AgentJob[]) { for (const job of jobs) this.durable.set(job.jobId, structuredClone(job)); }
  async allJobs(): Promise<AgentJob[]> { return Array.from(this.durable.values()).map(job => structuredClone(job)); }
  async job(jobId: string): Promise<AgentJob | undefined> { const job = this.durable.get(jobId); return job ? structuredClone(job) : undefined; }
  async jobsForList(): Promise<AgentJob[]> { return this.allJobs(); }
  async insertJob(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async replaceState(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> { const job = this.durable.get(jobId); return job ? [structuredClone(job)] : []; }
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> { this.durable.set(job.jobId, structuredClone(job)); return true; }
}

const task = (threadId: string) => ({ agentId: 'worker', label: 'Worker', prompt: 'work', status: 'running' as const, startedAt: 1_000, threadId });
const twoTaskJob = (jobId: string): AgentJob => ({
  jobId, status: 'running', createdAt: 1_000, finishedAt: null, taskCount: 2, results: [], visibility: 'hidden',
  parentChannel: 'sulla-desktop', parentThreadId: 'parent-thread', tasks: [task('thread-a'), task('thread-b')],
});

function harness() {
  const store = new InMemoryAgentStateStore([twoTaskJob('job-7')]);
  const repository = new AgentJobRepository(new PostgresConnection({ query: async() => { throw new Error('unexpected Postgres query') } }));
  const runtime = new JobRuntimeRegistry();
  const recovery = new JobRecoveryService(repository);
  const clock = new SystemClock();
  const states = new AgentStateService(store, runtime);
  const locator = new JobTaskLocator(repository, runtime, recovery);
  const stops = new JobStopService(states, runtime, clock, locator);
  const service = new AgentJobService(repository, runtime, recovery, clock, new JobIdGenerator(clock), locator, states, stops, new JobWrapUpService(stops, { send: async() => undefined }));
  return { service, store };
}

beforeEach(() => { surfaces.closed.length = 0; surfaces.fail = false; surfaces.absent = false; });

// Story: S5 a surface lives only as long as the agent task that opened it
// Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): surfaces survive failed/finished tasks
// Catches: a crashed or finished task leaving a hidden renderer (and its private clipboard and debugger) running until the 30-minute idle close
describe('AgentJobService closes hidden Files surfaces at terminal transitions', () => {
  it('failing one task closes only that task\'s surfaces (jobId#index and its thread)', async() => {
    // risk: resource leak + custody (sibling task's surfaces must stay)
    const { service } = harness();
    await service.failJob('job-7', 'boom', 1);
    expect([...surfaces.closed].sort()).toEqual(['job-7#1', 'thread-b']);
  });

  it('failing the whole job closes every task\'s surfaces', async() => {
    const { service, store } = harness();
    await service.failJob('job-7', 'boom');
    expect(store.durable.get('job-7')!.status).toBe('failed');
    expect([...surfaces.closed].sort()).toEqual(['job-7#0', 'job-7#1', 'thread-a', 'thread-b']);
  });

  it('completing the job closes every task\'s surfaces', async() => {
    const { service } = harness();
    const result = (threadId: string) => ({ label: 'Worker', status: 'success', output: 'done', threadId, contract: 'result' }) as any;
    await service.completeJob('job-7', [result('thread-a'), result('thread-b')]);
    expect([...surfaces.closed].sort()).toEqual(['job-7#0', 'job-7#1', 'thread-a', 'thread-b']);
  });

  it('a surface teardown error never prevents the task from settling', async() => {
    // risk: data accuracy (job stuck running because a renderer was already gone)
    surfaces.fail = true;
    const { service, store } = harness();
    await expect(service.failJob('job-7', 'boom')).resolves.toMatchObject({ recorded: true, jobTerminal: true });
    expect(store.durable.get('job-7')!.status).toBe('failed');
  });

  it('settles normally when no surface was ever opened, without constructing the surface service', async() => {
    // risk: data accuracy (job stuck running because teardown tried to build an Electron service, #5077)
    surfaces.absent = true;
    const { service, store } = harness();
    await expect(service.failJob('job-7', 'boom')).resolves.toMatchObject({ recorded: true, jobTerminal: true });
    expect(store.durable.get('job-7')!.status).toBe('failed');
    expect(surfaces.closed).toEqual([]);
  });
});
