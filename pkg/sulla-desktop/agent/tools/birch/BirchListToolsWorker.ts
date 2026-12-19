// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InputSchemaDef, ToolResponse } from '../base';
import { BirchToolBase } from './BirchToolBase';

/**
 * Discovers available Birch Paid Ads MCP tools and input schemas, with
 * optional keyword filtering and cache refresh.
 */
export class BirchListToolsWorker extends BirchToolBase {
  name = 'birch_list_tools';
  description = 'Discover available Birch Paid Ads MCP tools and input schemas for campaigns, rules, audiences, and reports. Supports optional keyword filtering and cache refresh.';
  schemaDef: InputSchemaDef = {
    account_id: {
      type:        'string',
      optional:    true,
      description: 'Optional Birch account_id. Omit to use the active Birch account without changing it.',
    },
    query: {
      type:        'string',
      optional:    true,
      description: 'Optional case-insensitive filter matched against tool name and description.',
    },
    refresh: {
      type:        'boolean',
      optional:    true,
      default:     false,
      description: 'When true, bypass the cached tool list and re-fetch tools/list from Birch MCP.',
    },
  };

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const ctx = this.requireExecutionContext();
      const accountId = this.extractOptionalAccountId(input);
      const query = typeof input.query === 'string' ? input.query : undefined;
      const refresh = input.refresh === true;
      const listed = await this.getClient().listTools(
        accountId,
        { query, refresh },
        ctx,
        this.resolveAbortSignal(),
      );
      return this.formatSuccess({
        account_id:  listed.account_id,
        label:       listed.label,
        tools:       listed.tools,
        total_count: listed.total_count,
        cached:      listed.cached,
      });
    } catch (error) {
      return this.formatError(error, 'Failed to list Birch MCP tools.');
    }
  }
}
