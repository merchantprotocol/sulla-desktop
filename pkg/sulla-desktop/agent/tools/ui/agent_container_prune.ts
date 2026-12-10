// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, type ToolResponse } from '../base';

import { AgentContainerPruneRuntimeFactory } from '@pkg/main/agentContainerPrune/AgentContainerPruneRuntimeFactory';
import type { AgentContainerPruner } from '@pkg/main/agentContainerPrune/AgentContainerPruner';

type ManualPrunePort = Pick<AgentContainerPruner, 'runManualPass'>;

/** Desktop-local on-demand pass. It defaults to a read-only dry run. */
export class AgentContainerPruneWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly pruner: ManualPrunePort = new AgentContainerPruneRuntimeFactory().createPruner()) {
    super();
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    const dryRun = input.dryRun !== false;
    const simulatedUsagePercent = input.simulateUsagePercent === undefined
      ? undefined
      : typeof input.simulateUsagePercent === 'number' ? input.simulateUsagePercent : Number.NaN;
    const result = await this.pruner.runManualPass({ dryRun, simulateUsagePercent: simulatedUsagePercent });
    const affected = dryRun ? result.planned.length : result.removed.length;
    const mode = dryRun ? 'would remove' : 'removed';

    return {
      successBoolean: result.status !== 'failed',
      responseString: result.message ?? `Agent-container prune ${ result.status }; ${ mode } ${ affected } container(s) via the ${ result.path } path.`,
      result,
    };
  }
}
