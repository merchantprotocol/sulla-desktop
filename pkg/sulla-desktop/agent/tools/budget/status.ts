// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { getHeartbeatPaceDecision, getUsageSummary, refreshProviderLimits } from '../../usage/providerUsage';
import type { UsageLimitSnapshot } from '../../usage/providerUsage';
import { QuotaFreshness, type QuotaFreshnessState } from '../../app/Services/ProviderUsage/QuotaFreshness';
import { getRunningWorkerCount } from '../agents/jobRegistry';
import { budgetPolicyService } from '../../services/BudgetPolicyService';
import { WorkflowExecutionCountRepository } from '../../app/Repositories/WorkflowExecutionCountRepository';
import { modelRouter as sharedModelRouter } from '../../languagemodels/modelRouter';
import { BaseTool, type ToolResponse } from '../base';

export class BudgetStatusWorker extends BaseTool {
  name = '';
  description = 'Read Budgeter policy, workflow-job counts, running agent count, and provider limits.';

  constructor(
    private readonly workflowExecutionCounts = new WorkflowExecutionCountRepository(),
    private readonly quotaFreshness = new QuotaFreshness(),
    private readonly providerRouter: Pick<typeof sharedModelRouter, 'providerInfo'> = sharedModelRouter,
  ) { super(); }

  protected async _validatedCall(): Promise<ToolResponse> {
    const policy = await budgetPolicyService.read();
    const workflowJobs: { limit: number | null; running: number | null; queued: number | null } = {
      limit: policy?.machine?.max_concurrent_workers ?? null,
      running: null as number | null,
      queued: null as number | null,
    };
    const agents = { running: null as number | null };
    let providerLimits: unknown = null;
    let pacer: Record<string, unknown> | null = null;
    const errors: string[] = [];

    try {
      const counts = await this.workflowExecutionCounts.count();
      workflowJobs.running = counts.running;
      workflowJobs.queued = counts.queued;
    } catch {
      errors.push('Workflow job counts are unavailable because the database read failed.');
    }
    try {
      agents.running = await getRunningWorkerCount();
    } catch {
      errors.push('The running agent count is unavailable because the database read failed.');
    }
    try {
      pacer = await getHeartbeatPaceDecision();
    } catch {
      errors.push('Heartbeat pacing status is unavailable because the settings read failed.');
    }
    try {
      const providers = await this.providerRouter.providerInfo(true);
      const codexConfigured = providers.some(provider => provider.id === 'codex' && (provider.connected || provider.status === 'error'));
      const heartbeatUsesCodex = pacer?.providerId === 'codex';
      if (codexConfigured || heartbeatUsesCodex) await refreshProviderLimits('codex');
      providerLimits = this.presentProviderLimits((await getUsageSummary(168)).limits);
    } catch {
      errors.push('Provider limits are unavailable because the usage read failed.');
    }

    const payload = {
      policy,
      workflowJobs,
      workflowJobsNote: 'limit caps how many new top-level workflow runs start at once; extra runs wait in order. Child runs and resumed (previously suspended) runs are not held back, so running can briefly read above limit. Agents are never limited by it.',
      agents,
      providerLimits,
      pacer,
      ...(errors.length ? { error: errors.join(' ') } : {}),
    };
    return { successBoolean: true, responseString: JSON.stringify(payload, null, 2), result: payload };
  }

  private presentProviderLimits(limits: Record<string, UsageLimitSnapshot | null>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(limits).map(([providerId, snapshot]) => {
      const windows = snapshot?.windows.map((window) => ({
        id: window.id,
        label: window.label,
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt,
        windowMinutes: window.windowMinutes,
        capturedAt: window.capturedAt,
        state: this.quotaFreshness.classify(window),
        source: window.source,
      })) ?? [];
      const state = this.providerState(windows.map((window) => window.state));
      return [providerId, {
        providerId,
        state,
        windows,
        ...(!windows.length && (providerId === 'codex' || providerId === 'claude-code')
          ? { reason: 'no live source, no plan configured' }
          : {}),
      }];
    }));
  }

  private providerState(states: QuotaFreshnessState[]): QuotaFreshnessState {
    if (states.includes('fresh')) return 'fresh';
    if (states.includes('stale')) return 'stale';
    return 'missing';
  }
}
