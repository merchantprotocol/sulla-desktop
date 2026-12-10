// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { budgetPolicyService } from '../../services/BudgetPolicyService';
import { BaseTool, type ToolResponse } from '../base';

export class BudgetSetPolicyWorker extends BaseTool {
  name = '';
  description = 'Set Budgeter workflow-job limit and provider policies without changing machine priority.';
  protected async _validatedCall(input: any): Promise<ToolResponse> {
    try {
      const policy = await budgetPolicyService.setPolicy(input.policy);
      return { successBoolean: true, responseString: JSON.stringify(policy, null, 2), result: policy };
    } catch (error) {
      const reason = (error as Error).message;
      const validation = reason === 'Invalid budget policy.'
        ? `${ reason } The optional machine.max_concurrent_workers field is the workflow-job limit and must be an integer >= 0.`
        : `Unable to save budget policy: ${ reason }`;
      return {
        successBoolean: false,
        responseString: validation,
      };
    }
  }
}
