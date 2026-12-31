// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BudgetStatusWorker } from '@pkg/agent/tools/budget/status';

const { readPolicy, runningAgents, usageSummary, refreshLimits } = vi.hoisted(() => ({
  readPolicy: vi.fn(), runningAgents: vi.fn(), usageSummary: vi.fn(),
  refreshLimits: vi.fn(),
}));

vi.mock('@pkg/agent/services/BudgetPolicyService', () => ({ budgetPolicyService: { read: readPolicy } }));
vi.mock('@pkg/agent/tools/agents/jobRegistry', () => ({ getRunningWorkerCount: runningAgents }));
vi.mock('@pkg/agent/usage/providerUsage', () => ({ getUsageSummary: usageSummary, refreshProviderLimits: refreshLimits }));

describe('budget/status workflow-job counts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readPolicy.mockResolvedValue({ machine: { max_concurrent_workers: 3 } });
    runningAgents.mockResolvedValue(8);
    usageSummary.mockResolvedValue({ limits: {} });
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

  // Story: Jonathon's budget status avoids starting Codex when Codex is not configured
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, Opus must-fix
  // Catches: opening budget/status unexpectedly spawning an unconfigured Codex CLI
  it('does not refresh Codex limits when Codex is unconfigured', async() => {
    const providerInfo = vi.fn(async() => [{ id: 'claude-code', connected: true, status: 'connected' }]);
    const worker = new BudgetStatusWorker({ count: vi.fn(async() => ({ running: 0, queued: 0 })) } as any, undefined, { providerInfo } as any);
    const response = await (worker as any)._validatedCall();
    expect(response.successBoolean).toBe(true);
    expect(refreshLimits).not.toHaveBeenCalledWith('codex');
  });

  // Story: A weekly-only Claude reading taken seconds ago is reported as fresh by budget/status
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C2/C5, live acceptance round 3
  // Catches: a missing 5-hour window turning a live weekly reading into stale or missing
  it('reports a 31 s old weekly-only reading as fresh', async() => {
    const capturedAt = new Date(Date.now() - 31_000).toISOString();
    const weekly = { id: 'seven_day', label: 'Weekly', usedPercent: 35, resetsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(), windowMinutes: 10_080, capturedAt, source: 'live' };
    usageSummary.mockResolvedValue({ limits: { 'claude-code': { providerId: 'claude-code', capturedAt, windows: [weekly] } } });
    const worker = new BudgetStatusWorker({ count: vi.fn(async() => ({ running: 0, queued: 0 })) } as any, undefined, { providerInfo: vi.fn(async() => [{ id: 'claude-code', connected: true, status: 'connected' }]) } as any);

    const response = await (worker as any)._validatedCall();

    expect(response.result.providerLimits['claude-code'].state).toBe('fresh');
  });
});
