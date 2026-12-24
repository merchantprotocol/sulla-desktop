// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BudgetStatusWorker } from '@pkg/agent/tools/budget/status';

const { readPolicy, runningAgents, usageSummary, paceDecision, refreshLimits } = vi.hoisted(() => ({
  readPolicy: vi.fn(), runningAgents: vi.fn(), usageSummary: vi.fn(),
  paceDecision: vi.fn(), refreshLimits: vi.fn(),
}));

vi.mock('@pkg/agent/services/BudgetPolicyService', () => ({ budgetPolicyService: { read: readPolicy } }));
vi.mock('@pkg/agent/tools/agents/jobRegistry', () => ({ getRunningWorkerCount: runningAgents }));
vi.mock('@pkg/agent/usage/providerUsage', () => ({ getUsageSummary: usageSummary, getHeartbeatPaceDecision: paceDecision, refreshProviderLimits: refreshLimits }));

describe('budget/status workflow-job counts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readPolicy.mockResolvedValue({ machine: { max_concurrent_workers: 3 } });
    runningAgents.mockResolvedValue(8);
    usageSummary.mockResolvedValue({ limits: {} });
    paceDecision.mockResolvedValue({ providerId: 'claude-code' });
  });

  // Story: Jonathon can see the workflow-job limit and live running/queued counts so that Budgeter reports what the machine setting actually controls
  // Asked: 2026-12-10 · Source: ACCEPTANCE-workflow-job-cap.md W8
  // Catches: budget/status reporting agent counts as the capped resource or omitting queued workflow jobs
  it('reports the configured limit with running and queued workflow jobs', async() => {
    const worker = new BudgetStatusWorker({ count: vi.fn(async() => ({ running: 2, queued: 4 })) } as any);

    const response = await (worker as any)._validatedCall();

    expect(response.successBoolean).toBe(true);
    expect(response.result.workflowJobs).toEqual({ limit: 3, running: 2, queued: 4 });
    expect(response.result.agents).toEqual({ running: 8 });
  });

  // Story: Jonathon can still read the configured workflow-job cap when its live database counts are unavailable so that one failed read does not break Budgeter status
  // Asked: 2026-12-10 · Source: ACCEPTANCE-workflow-job-cap.md W8
  // Catches: a workflow count query failure failing the whole status call or hiding the configured limit
  it('keeps the limit available and marks counts unknown after a failed database read', async() => {
    const worker = new BudgetStatusWorker({ count: vi.fn(async() => { throw new Error('synthetic database failure'); }) } as any);

    const response = await (worker as any)._validatedCall();

    expect(response.successBoolean).toBe(true);
    expect(response.result.workflowJobs).toEqual({ limit: 3, running: null, queued: null });
    expect(response.result.error).toContain('Workflow job counts are unavailable');
    expect(response.result.agents).toEqual({ running: 8 });
  });

  // Story: Jonathon's budget status avoids starting Codex when Codex is neither configured nor pacing Heartbeat
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, Opus must-fix
  // Catches: opening budget/status unexpectedly spawning an unconfigured Codex CLI
  it('does not refresh Codex limits when Codex is unconfigured and the pacer uses another provider', async() => {
    const providerInfo = vi.fn(async() => [{ id: 'claude-code', connected: true, status: 'connected' }]);
    const worker = new BudgetStatusWorker({ count: vi.fn(async() => ({ running: 0, queued: 0 })) } as any, undefined, { providerInfo } as any);
    const response = await (worker as any)._validatedCall();
    expect(response.successBoolean).toBe(true);
    expect(refreshLimits).not.toHaveBeenCalledWith('codex');
  });

});
