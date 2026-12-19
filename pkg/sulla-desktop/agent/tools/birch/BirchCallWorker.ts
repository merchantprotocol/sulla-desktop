// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BirchValidationError } from '../../integrations/birch/BirchErrorSanitizer';
import {
  BirchMcpClient,
  type BirchCallToolOptions,
} from '../../integrations/birch/BirchMcpClient';
import {
  ToolInputValidationError,
  type InputSchemaDef,
  type ToolResponse,
} from '../base';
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
    timeout_ms: {
      type:        'number',
      optional:    true,
      description: 'Optional request timeout in milliseconds (integer 1000-300000). Defaults to 120000 (120s).',
    },
    retry_on_rate_limit: {
      type:        'boolean',
      optional:    true,
      description: 'Optional override for bounded 429/502/503/504 retry. Omit to auto-retry only tools annotated readOnlyHint or non-destructive idempotentHint; set true to opt in or false to disable.',
    },
  };

  /**
   * Preserves raw, uncoerced values for `timeout_ms` and `retry_on_rate_limit`
   * so BaseTool.parseInput never coerces invalid types (e.g. strings/numbers/null)
   * into booleans/numbers before strict BirchValidationError checks in `_validatedCall`.
   * Rejects explicit `arguments: null` after `BaseTool.parseInput` so `null` is
   * never silently coerced to `{}` while omitted/`undefined` `arguments` still default to `{}`.
   */
  protected parseInput(raw: unknown): Record<string, unknown> {
    let source: unknown = raw;

    if (typeof source === 'string') {
      try {
        source = JSON.parse(source);
      } catch {
        source = { raw: source };
      }
    }

    if (source && typeof source === 'object' && !Array.isArray(source)) {
      const record = source as Record<string, unknown>;
      const nestedInput = record.input;
      if (nestedInput && typeof nestedInput === 'object' && !Array.isArray(nestedInput)) {
        const nestedRecord = nestedInput as Record<string, unknown>;
        const topLevelHasSchemaFields = Object.keys(this.schemaDef).some((key) => record[key] !== undefined);
        const nestedHasSchemaFields = Object.keys(this.schemaDef).some((key) => nestedRecord[key] !== undefined);
        if (!topLevelHasSchemaFields && nestedHasSchemaFields) {
          source = nestedRecord;
        }
      }
    }

    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      return super.parseInput(source);
    }

    const sourceRecord = source as Record<string, unknown>;
    const hasTimeoutMs = Object.prototype.hasOwnProperty.call(sourceRecord, 'timeout_ms') &&
      sourceRecord.timeout_ms !== undefined;
    const hasRetryOnRateLimit = Object.prototype.hasOwnProperty.call(sourceRecord, 'retry_on_rate_limit') &&
      sourceRecord.retry_on_rate_limit !== undefined;

    let inputForBase: Record<string, unknown> = sourceRecord;
    if (hasTimeoutMs || hasRetryOnRateLimit) {
      const sanitizedSource: Record<string, unknown> = { ...sourceRecord };
      delete sanitizedSource.timeout_ms;
      delete sanitizedSource.retry_on_rate_limit;
      inputForBase = sanitizedSource;
    }

    const parsed = super.parseInput(inputForBase);

    if (
      Object.prototype.hasOwnProperty.call(sourceRecord, 'arguments') &&
      sourceRecord.arguments === null
    ) {
      throw new ToolInputValidationError('Input validation failed:\nExpected object for arguments');
    }

    if (hasTimeoutMs) {
      parsed.timeout_ms = sourceRecord.timeout_ms;
    }
    if (hasRetryOnRateLimit) {
      parsed.retry_on_rate_limit = sourceRecord.retry_on_rate_limit;
    }

    return parsed;
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const ctx = this.requireExecutionContext();
      const accountId = this.extractOptionalAccountId(input);
      const toolName = this.validateToolName(input.tool);
      const toolArgs = this.validateToolArguments(input.arguments);
      const timeoutMs = this.validateTimeoutMs(input.timeout_ms);
      const retryOnRateLimit = this.validateRetryOnRateLimit(input.retry_on_rate_limit);
      const callOptions: BirchCallToolOptions | undefined =
        timeoutMs !== undefined || retryOnRateLimit !== undefined
          ? {
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(retryOnRateLimit !== undefined ? { retryOnRateLimit } : {}),
          }
          : undefined;
      const result = await this.getClient().callTool(
        accountId,
        toolName,
        toolArgs,
        ctx,
        this.resolveAbortSignal(),
        callOptions,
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

  private validateTimeoutMs(rawTimeout: unknown): number | undefined {
    if (rawTimeout === undefined) {
      return undefined;
    }
    if (
      typeof rawTimeout !== 'number' ||
      !Number.isInteger(rawTimeout) ||
      rawTimeout < BirchMcpClient.MIN_CALL_TIMEOUT_MS ||
      rawTimeout > BirchMcpClient.MAX_CALL_TIMEOUT_MS
    ) {
      throw new BirchValidationError(
        'invalid_timeout',
        'Birch timeout_ms must be an integer between 1000 and 300000 milliseconds.',
      );
    }
    return rawTimeout;
  }

  private validateRetryOnRateLimit(rawRetryFlag: unknown): boolean | undefined {
    if (rawRetryFlag === undefined) {
      return undefined;
    }
    if (typeof rawRetryFlag !== 'boolean') {
      throw new BirchValidationError(
        'invalid_retry_flag',
        'Birch retry_on_rate_limit must be a boolean.',
      );
    }
    return rawRetryFlag;
  }
}
