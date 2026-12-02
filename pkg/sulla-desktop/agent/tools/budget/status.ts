// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { getUsageSummary } from '../../usage/providerUsage';
import { getRunningContainerWorkerCount, getRunningWorkerCount } from '../agents/jobRegistry';
import { budgetPolicyService } from '../../services/BudgetPolicyService';
import { BaseTool, type ToolResponse } from '../base';

export class BudgetStatusWorker extends BaseTool {
  name = ''; description = '';
  protected async _validatedCall(): Promise<ToolResponse> {
    const [policy, running, containerAgentCap, runningContainers, usage] = await Promise.all([
      budgetPolicyService.read(), getRunningWorkerCount(), budgetPolicyService.containerAgentCap(), getRunningContainerWorkerCount(), getUsageSummary(168),
    ]);
    const payload = { policy, running, containerAgentCap, runningContainers, providerLimits: usage.limits };
    return { successBoolean: true, responseString: JSON.stringify(payload, null, 2), result: payload };
  }
}
