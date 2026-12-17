// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BirchValidationError } from '../../integrations/birch/BirchErrorSanitizer';
import type { InputSchemaDef, ToolResponse } from '../base';
import { BirchToolBase } from './BirchToolBase';

/**
 * Invokes any Birch Paid Ads MCP tool (read or write) directly against the
 * active or specified Birch account without artificial draft-only gates.
 */
export class BirchCallWorker extends BirchToolBase {
  name = 'birch_call';
  description = 'Invoke any Birch Paid Ads MCP tool (read or write: campaigns, ad sets, rules, audiences, reports) directly on the active or specified Birch account.';
  schemaDef: InputSchemaDef = {
    tool: {
      type:        'string',
      description: 'Birch MCP tool name to invoke (discover exact names with birch/list_tools).',
    },
    arguments: {
      type:        'object',
      optional:    true,
      default:     {},
      description: 'Plain JSON object of arguments for the Birch MCP tool. Defaults to {}.',
    },
    account_id: {
      type:        'string',
      optional:    true,
      description: 'Optional Birch account_id. Omit to use the active Birch account without changing it.',
    },
  };

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const ctx = this.requireExecutionContext();
      const accountId = this.extractOptionalAccountId(input);
      const toolName = this.validateToolName(input.tool);
      const toolArgs = this.validateToolArguments(input.arguments);
      const result = await this.getClient().callTool(
        accountId,
        toolName,
        toolArgs,
        ctx,
        this.resolveAbortSignal(),
      );
      return this.formatSuccess(result);
    } catch (error) {
      return this.formatError(error, 'Failed to invoke Birch MCP tool.');
    }
  }

  private validateToolName(rawTool: unknown): string {
    if (typeof rawTool !== 'string' || rawTool.trim() === '') {
      throw new BirchValidationError(
        'invalid_tool_name',
        'Birch tool name must be a non-empty string.',
      );
    }
    return rawTool.trim();
  }

  private validateToolArguments(rawArgs: unknown): Record<string, unknown> {
    if (rawArgs === undefined) {
      return {};
    }
    if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
      throw new BirchValidationError(
        'invalid_arguments',
        'Birch tool arguments must be a plain JSON object.',
      );
    }
    const proto = Object.getPrototypeOf(rawArgs);
    if (proto !== Object.prototype && proto !== null) {
      throw new BirchValidationError(
        'invalid_arguments',
        'Birch tool arguments must be a plain JSON object.',
      );
    }
    return rawArgs as Record<string, unknown>;
  }
}
