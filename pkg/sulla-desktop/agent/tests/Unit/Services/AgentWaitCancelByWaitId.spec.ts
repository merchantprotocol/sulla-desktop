// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: A manager's own timed agents/wait is not cancelled by the runtime's retry bookkeeping.
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), B3 review fixes (#4062)
// Catches: cancelling a retry wait also cancelling the newer wait the agent scheduled for the same task.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../database/PostgresClient', () => ({ postgresClient: {} }));
vi.mock('../../../app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {} }));
vi.mock('../../../tools/agents/jobRegistry', () => ({ getJob: async() => undefined }));
vi.mock('../../../services/AgentExecutionReadiness', () => ({ waitForAutomaticAgentExecution: async() => {} }));

import { AgentWaitServiceProvider } from '../../../services/AgentWaitServices';

function provider(repoResult: boolean) {
  const repository = { cancel: vi.fn(async() => repoResult) };
  const scheduler = { cancel: vi.fn() };
  const instance = Object.assign(Object.create(AgentWaitServiceProvider.prototype), { repository, scheduler }) as AgentWaitServiceProvider;
  return { instance, repository, scheduler };
}

describe('AgentWaitServiceProvider.cancel', () => {
  it('leaves the timer of a newer wait alone when the given waitId no longer matches', async() => {
    // risk: the recovery cancels its stale retry id and kills the agent's own scheduled wake timer
    const { instance, scheduler, repository } = provider(false);
    expect(await instance.cancel('job', 0, 'stale-retry')).toBe(false);
    expect(repository.cancel).toHaveBeenCalledWith('job', 0, 'stale-retry');
    expect(scheduler.cancel).not.toHaveBeenCalled();
  });

  it('cancels the timer when that exact wait was cancelled, or when no waitId is given', async() => {
    // risk: a cancelled wait still fires its timer
    const a = provider(true);
    await a.instance.cancel('job', 0, 'retry');
    expect(a.scheduler.cancel).toHaveBeenCalledWith('job', 0);
    const b = provider(false);
    await b.instance.cancel('job', 0);
    expect(b.scheduler.cancel).toHaveBeenCalledWith('job', 0);
  });
});
