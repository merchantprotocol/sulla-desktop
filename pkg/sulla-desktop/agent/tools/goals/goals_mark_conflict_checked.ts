// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GoalsToolBase } from './common';

import type { GoalsConflictCheck } from '../../goals/GoalsPolicy';
import type { ToolResponse } from '../base';

export class GoalsMarkConflictCheckedWorker extends GoalsToolBase {
  name = '';
  description = '';

  protected async _validatedCall(input: Record<string, any>): Promise<ToolResponse> {
    const result = await this.policy.markConflictChecked(input.goal_id, {
      revision: input.revision,
      verdict: input.verdict,
      reason: input.reason,
    } as GoalsConflictCheck, this.context());
    return this.response(true, result);
  }
}
