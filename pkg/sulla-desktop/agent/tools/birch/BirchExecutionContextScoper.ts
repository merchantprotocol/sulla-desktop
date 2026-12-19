// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  BirchAccountResolver,
  type BirchResolvedAccount,
} from '../../integrations/birch/BirchAccountResolver';
import {
  BirchAuthError,
  BirchValidationError,
} from '../../integrations/birch/BirchErrorSanitizer';
import { scopeToolExecutionContextToAccount } from '../credentialScope';
import type { ToolExecutionContext } from '../executionContext';

export interface BirchAccountResolutionPort {
  resolveAccount(
    requestedAccountId?: string,
    agentContext?: ToolExecutionContext,
  ): Promise<BirchResolvedAccount>;
}

export type BirchAccountScopeBinder = (
  ctx: ToolExecutionContext,
  integrationId: string,
  accountId: string,
) => Promise<ToolExecutionContext>;

export class BirchExecutionContextScopeError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = 'BirchExecutionContextScopeError';
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Resolves the target Birch account in read-only mode and binds the caller's
 * ToolExecutionContext to that exact account before executing authenticated
 * Birch MCP tools. Never mutates the active account pointer.
 */
export class BirchExecutionContextScoper {
  private static readonly INTEGRATION_ID = 'birch';
  private static readonly METADATA_ONLY_TOOLS = new Set(['list_accounts', 'birch_list_accounts']);

  constructor(
    private readonly accountResolver: BirchAccountResolutionPort = new BirchAccountResolver(),
    private readonly scopeToAccount: BirchAccountScopeBinder = scopeToolExecutionContextToAccount,
  ) {}

  requiresScopedContext(toolNameOrEndpoint: string): boolean {
    const normalized = toolNameOrEndpoint.trim();
    return normalized.length > 0 && !BirchExecutionContextScoper.METADATA_ONLY_TOOLS.has(normalized);
  }

  async scope(
    toolNameOrEndpoint: string,
    params: unknown,
    executionContext: ToolExecutionContext | undefined,
  ): Promise<ToolExecutionContext | undefined> {
    if (!this.requiresScopedContext(toolNameOrEndpoint)) {
      return executionContext;
    }

    if (!executionContext) {
      throw new BirchExecutionContextScopeError(
        'Tool session is missing verified execution context',
        403,
      );
    }

    const hasExplicitAccountId = this.hasAccountIdField(params);
    const rawAccountId = hasExplicitAccountId
      ? (params as Record<string, unknown>).account_id
      : undefined;

    if (hasExplicitAccountId && rawAccountId !== undefined && rawAccountId !== null && typeof rawAccountId !== 'string') {
      // Non-string account_id: leave unscoped so the Birch tool returns its
      // structured validation error rather than an opaque 403.
      return executionContext;
    }

    const requestedAccountId = typeof rawAccountId === 'string' ? rawAccountId : undefined;

    let resolved: BirchResolvedAccount;
    try {
      resolved = await this.accountResolver.resolveAccount(
        requestedAccountId,
        executionContext,
      );
    } catch (error) {
      if (error instanceof BirchValidationError || error instanceof BirchAuthError) {
        // Blank/unknown/disconnected/zero accounts: leave unscoped so the Birch
        // tool returns its clean structured JSON error instead of an opaque 403.
        return executionContext;
      }
      throw new BirchExecutionContextScopeError(
        error instanceof Error ? error.message : 'Unable to resolve Birch account for credential scoping',
        403,
      );
    }

    try {
      return await this.scopeToAccount(
        executionContext,
        BirchExecutionContextScoper.INTEGRATION_ID,
        resolved.account_id,
      );
    } catch (error) {
      throw new BirchExecutionContextScopeError(
        error instanceof Error ? error.message : 'Verified credential scope does not match the selected tool target',
        403,
      );
    }
  }

  private hasAccountIdField(params: unknown): boolean {
    return Boolean(params && typeof params === 'object' && !Array.isArray(params) && 'account_id' in params);
  }
}
