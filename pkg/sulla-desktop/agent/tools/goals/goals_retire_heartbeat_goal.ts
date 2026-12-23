// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GoalsToolBase } from './common';

import type { ToolResponse } from '../base';

export class GoalsRetireHeartbeatGoalWorker extends GoalsToolBase {
  name = '';
  description = '';

  protected async _validatedCall(input: Record<string, any>): Promise<ToolResponse> {
    const retired = await this.policy.retireHeartbeatGoal(input.goal_id, input.reason, this.context(), input.conflict_retire === true);
    return this.response(true, { goalId: input.goal_id, retired });
  }
}
