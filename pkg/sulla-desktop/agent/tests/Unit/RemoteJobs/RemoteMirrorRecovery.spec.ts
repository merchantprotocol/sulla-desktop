// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { describe, expect, it, vi } from 'vitest';

import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, safeStorage: {} };
});
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));

const job = (jobId: string, task: object): AgentJob => ({
  jobId, status: 'running', createdAt: 0, finishedAt: null, taskCount: 1, results: [], visibility: 'hidden',
  tasks: [{ agentId: 'worker', label: 'Worker', prompt: 'work', status: 'running', startedAt: 0, ...task }],
} as unknown as AgentJob);

describe('restart recovery and remote mirrors', () => {
  // Story: A remote job is never re-run on this Mac after a restart
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10
  // Catches: the interrupted-job resumer treating a mirror as a local runner that died
  it('resumes interrupted local jobs but never claims a mirror of a remote job', async() => {
    const durable = new Map([
      ['local', job('local', { runLocation: 'container' })],
      ['mirror', job('mirror', { runLocation: 'remote', remote: { deviceId: 'E', requestId: 'req-1' } })],
    ]);
    const store = {
      allJobs:      async() => [...durable.values()].map(value => structuredClone(value)),
      jobsForList:  async() => [...durable.values()].map(value => structuredClone(value)),
      job:          async(id: string) => structuredClone(durable.get(id)),
      replaceState: async(next: AgentJob) => { durable.set(next.jobId, structuredClone(next)) },
    } as unknown as AgentStateStore;
    const states = new AgentStateService(store, { jobs: new Map() }, () => 1);
    const before = structuredClone(durable.get('mirror'));

    const claimed = await states.claimInterruptedJobs();
    const direct = await states.claimInterruptedJob('mirror');

    expect(claimed.resumable.map(value => value.jobId)).toEqual(['local']);
    expect([...direct.resumable, ...direct.exhausted]).toEqual([]);
    expect(durable.get('mirror')).toEqual(before);
  });
});
