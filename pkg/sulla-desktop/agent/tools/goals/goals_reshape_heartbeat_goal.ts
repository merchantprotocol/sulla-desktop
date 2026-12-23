// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GoalsToolBase } from './common';

import type { HeartbeatGoalInput } from '../../goals/GoalsPolicy';
import type { ToolResponse } from '../base';

export class GoalsReshapeHeartbeatGoalWorker extends GoalsToolBase {
  name = '';
  description = '';

  protected async _validatedCall(input: Record<string, any>): Promise<ToolResponse> {
    const id = await this.policy.reshapeHeartbeatGoal(input.goal_id, this.toGoal(input), this.context());
    return this.response(true, { goalId: id, status: 'active' });
  }

  private toGoal(input: Record<string, any>): HeartbeatGoalInput {
    return {
      text: input.text,
      metric: input.metric,
      currentValue: input.current_value,
      nextMilestone: input.next_milestone,
      fitNote: input.fit_note,
      ...(input.cites_human_goal_id ? { citesHumanGoalId: input.cites_human_goal_id } : {}),
      conflictCheck: input.conflict_check,
    };
  }
}
