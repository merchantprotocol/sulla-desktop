// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, type ToolResponse } from '../base';

import { AgentContainerPruneRuntimeFactory } from '@pkg/main/agentContainerPrune/AgentContainerPruneRuntimeFactory';
import type { AgentContainerPruner } from '@pkg/main/agentContainerPrune/AgentContainerPruner';
import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';

type ManualPrunePort = Pick<AgentContainerPruner, 'runManualPass'>;
type MaintenanceDeferral = { defer: boolean; reasons: readonly string[] };

/** Desktop-local on-demand pass. It defaults to a read-only dry run. */
export class AgentContainerPruneWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly pruner: ManualPrunePort = new AgentContainerPruneRuntimeFactory().createPruner(),
    private readonly maintenanceDeferral: () => MaintenanceDeferral = () => getWakeAdmission().maintenanceDeferral(),
  ) {
    super();
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    const dryRun = input.dryRun !== false;
    const simulatedUsagePercent = input.simulateUsagePercent === undefined
      ? undefined
      : typeof input.simulateUsagePercent === 'number' ? input.simulateUsagePercent : Number.NaN;

    if (!dryRun) {
      const maintenance = this.readMaintenanceDeferral();

      if (maintenance.defer) {
        const reasons = [...maintenance.reasons];
        const reasonText = reasons.length > 0 ? ` (${ reasons.join(', ') })` : '';
        const message = `Agent-container prune deferred by wake admission${ reasonText }; retry after maintenance clears.`;

        return {
          successBoolean: true,
          responseString: message,
          result: { status: 'deferred', trigger: 'manual', dryRun, reasons, message },
        };
      }
    }

    const result = await this.pruner.runManualPass({ dryRun, simulateUsagePercent: simulatedUsagePercent });
    const affected = dryRun ? result.planned.length : result.removed.length;
    const mode = dryRun ? 'would remove' : 'removed';

    return {
      successBoolean: result.status !== 'failed',
      responseString: result.message ?? `Agent-container prune ${ result.status }; ${ mode } ${ affected } container(s) via the ${ result.path } path.`,
      result,
    };
  }

  private readMaintenanceDeferral(): MaintenanceDeferral {
    try {
      return this.maintenanceDeferral();
    } catch {
      return { defer: true, reasons: ['maintenance status unavailable'] };
    }
  }
}
