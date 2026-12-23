// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GoalsToolBase } from './common';

export class GoalsStatusWorker extends GoalsToolBase {
  name = '';
  description = '';

  protected async _validatedCall(): Promise<import('../base').ToolResponse> {
    const result = await this.policy.read(this.context());
    if (result.status === 'unavailable') return this.response(false, { available: false, reason: result.reason });
    const record = result.record;
    return this.response(true, {
      available: true,
      meta: record.meta,
      humanGoals: record.humanGoals.filter(goal => goal.status === 'active').map(goal => ({
        id: goal.id, horizon: goal.horizon, ...(goal.project ? { project: goal.project } : {}), text: goal.text,
        status: goal.status, ...(goal.projectStatus ? { projectStatus: goal.projectStatus } : {}),
        ...(goal.nextMilestone ? { nextMilestone: goal.nextMilestone } : {}), source: goal.source, confidence: goal.confidence,
      })),
      heartbeatGoals: record.heartbeatGoals.map(goal => ({
        id: goal.id, text: goal.text, metric: goal.metric, currentValue: goal.currentValue,
        nextMilestone: goal.nextMilestone, fitNote: goal.fitNote, status: goal.status,
        conflictCheckedAtRevision: goal.conflictCheckedAtRevision,
        ...(goal.citesHumanGoalId ? { citesHumanGoalId: goal.citesHumanGoalId } : {}),
      })),
      vetoed: record.vetoed.map(goal => ({ id: goal.id, text: goal.text })),
    });
  }
}
