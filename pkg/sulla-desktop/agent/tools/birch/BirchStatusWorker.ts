// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InputSchemaDef, ToolResponse } from '../base';
import { BirchToolBase } from './BirchToolBase';

/**
 * Checks live Birch Paid Ads MCP connectivity, session health, and tool count
 * for the active or specified Birch account.
 */
export class BirchStatusWorker extends BirchToolBase {
  name = 'birch_status';
  description = 'Check live Birch Paid Ads MCP connectivity, session health, and available tool count for the active or specified Birch account.';
  schemaDef: InputSchemaDef = {
    account_id: {
      type:        'string',
      optional:    true,
      description: 'Optional Birch account_id to check. Omit to use the active Birch account without changing it.',
    },
  };

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const ctx = this.requireExecutionContext();
      const accountId = this.extractOptionalAccountId(input);
      const status = await this.getClient().getStatus(accountId, ctx, this.resolveAbortSignal());
      return this.formatSuccess({
        account_id:     status.account_id,
        label:          status.label,
        connected:      status.connected,
        healthy:        status.healthy,
        session_active: status.session_active,
        tool_count:     status.tool_count,
      });
    } catch (error) {
      return this.formatError(error, 'Failed to check Birch account status.');
    }
  }
}
