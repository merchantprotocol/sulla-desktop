// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

import { getIntegrationService, type IntegrationAccount } from '../../services/IntegrationService';
import type { ToolExecutionContext } from '../../tools/executionContext';
import {
  BirchAuthError,
  BirchError,
  BirchErrorSanitizer,
  BirchValidationError,
} from './BirchErrorSanitizer';

export interface BirchIntegrationAccountPort {
  getAccounts(
    integrationId: string,
    options?: { strict?: boolean; agentContext?: ToolExecutionContext },
  ): Promise<IntegrationAccount[]>;
  getActiveAccountId(
    integrationId: string,
    options?: { strict?: boolean; agentContext?: ToolExecutionContext },
  ): Promise<string>;
}

export interface BirchAccountSummary {
  account_id: string;
  label: string;
  connected: boolean;
  active: boolean;
}

export interface BirchListAccountsResult {
  accounts: BirchAccountSummary[];
  active_account_id: string | null;
}

export interface BirchResolvedAccount {
  account_id: string;
  label: string;
  connected: true;
  active: boolean;
}

/**
 * Resolves and lists Birch accounts in read-only mode.
 * Strictly never mutates the active-account pointer (never calls setActiveAccount).
 */
export class BirchAccountResolver {
  private static readonly INTEGRATION_ID = 'birch';
  private static readonly NO_ACCOUNTS_MESSAGE = 'No Birch accounts connected. Connect one in Integrations -> Paid Ads -> Birch.';

  constructor(
    private readonly accountsPort?: BirchIntegrationAccountPort,
    private readonly sanitizer: BirchErrorSanitizer = new BirchErrorSanitizer(),
  ) {}

  async listAccounts(agentContext?: ToolExecutionContext): Promise<BirchListAccountsResult> {
    let rawAccounts: IntegrationAccount[];
    try {
      rawAccounts = await this.port().getAccounts(BirchAccountResolver.INTEGRATION_ID, {
        strict: false,
        ...(agentContext ? { agentContext } : {}),
      });
    } catch (error) {
      throw this.sanitizer.sanitizeError(error, 'Failed to list Birch accounts.');
    }

    if (!Array.isArray(rawAccounts) || rawAccounts.length === 0) {
      return { accounts: [], active_account_id: null };
    }

    const accounts: BirchAccountSummary[] = rawAccounts.map(account => ({
      account_id: account.account_id,
      label:      account.label || account.account_id,
      connected:  Boolean(account.connected),
      active:     Boolean(account.active),
    }));

    let activeAccountId = accounts.find(account => account.active)?.account_id ?? null;
    if (!activeAccountId) {
      try {
        const resolved = await this.port().getActiveAccountId(BirchAccountResolver.INTEGRATION_ID, {
          strict: true,
          ...(agentContext ? { agentContext } : {}),
        });
        if (resolved && accounts.some(account => account.account_id === resolved)) {
          activeAccountId = resolved;
        }
      } catch {
        activeAccountId = null;
      }
    }

    return {
      accounts,
      active_account_id: activeAccountId,
    };
  }

  async resolveAccount(
    requestedAccountId?: string,
    agentContext?: ToolExecutionContext,
  ): Promise<BirchResolvedAccount> {
    if (requestedAccountId !== undefined) {
      if (typeof requestedAccountId !== 'string' || requestedAccountId.trim() === '') {
        throw new BirchValidationError(
          'invalid_account_id',
          'Birch account_id must be a non-empty string when provided.',
        );
      }
      return this.resolveExplicitAccount(requestedAccountId.trim(), agentContext);
    }

    return this.resolveActiveAccount(agentContext);
  }

  private async resolveExplicitAccount(
    accountId: string,
    agentContext?: ToolExecutionContext,
  ): Promise<BirchResolvedAccount> {
    const accounts = await this.fetchStrictAccounts(agentContext);
    const match = accounts.find(candidate => candidate.account_id === accountId);

    if (!match) {
      const available = accounts.map(candidate => candidate.account_id);
      const safeRequested = this.sanitizer.sanitizeMessage(accountId, 128);
      const availability = available.length > 0
        ? `Available accounts: ${ available.join(', ') }.`
        : 'No Birch accounts are currently configured.';
      throw new BirchValidationError(
        'unknown_account',
        `Unknown Birch account "${ safeRequested }". ${ availability }`,
        {
          details: {
            requested_account_id:  safeRequested,
            available_account_ids: available,
          },
        },
      );
    }

    if (!match.connected) {
      throw new BirchAuthError(
        'account_disconnected',
        `Birch account "${ match.account_id }" is disconnected. Reconnect it in Integrations -> Paid Ads -> Birch.`,
        {
          status:            401,
          reconnectRequired: true,
          details:           { account_id: match.account_id },
        },
      );
    }

    return {
      account_id: match.account_id,
      label:      match.label || match.account_id,
      connected:  true,
      active:     Boolean(match.active),
    };
  }

  private async resolveActiveAccount(agentContext?: ToolExecutionContext): Promise<BirchResolvedAccount> {
    const accounts = await this.fetchStrictAccounts(agentContext);
    if (accounts.length === 0) {
      throw new BirchAuthError(
        'no_connected_accounts',
        BirchAccountResolver.NO_ACCOUNTS_MESSAGE,
        { status: 401, reconnectRequired: true },
      );
    }

    let activeId: string | undefined;
    try {
      activeId = await this.port().getActiveAccountId(BirchAccountResolver.INTEGRATION_ID, {
        strict: true,
        ...(agentContext ? { agentContext } : {}),
      });
    } catch {
      activeId = undefined;
    }

    const activeMatch = (activeId ? accounts.find(account => account.account_id === activeId) : undefined)
      ?? accounts.find(account => account.active)
      ?? accounts.find(account => account.connected);

    if (!activeMatch) {
      throw new BirchAuthError(
        'no_connected_accounts',
        BirchAccountResolver.NO_ACCOUNTS_MESSAGE,
        { status: 401, reconnectRequired: true },
      );
    }

    if (!activeMatch.connected) {
      const anyConnected = accounts.some(account => account.connected);
      if (!anyConnected) {
        throw new BirchAuthError(
          'no_connected_accounts',
          BirchAccountResolver.NO_ACCOUNTS_MESSAGE,
          { status: 401, reconnectRequired: true },
        );
      }
      throw new BirchAuthError(
        'account_disconnected',
        `Active Birch account "${ activeMatch.account_id }" is disconnected. Reconnect it in Integrations -> Paid Ads -> Birch or specify a connected account_id.`,
        {
          status:            401,
          reconnectRequired: true,
          details:           { account_id: activeMatch.account_id },
        },
      );
    }

    return {
      account_id: activeMatch.account_id,
      label:      activeMatch.label || activeMatch.account_id,
      connected:  true,
      active:     Boolean(activeMatch.active),
    };
  }

  private async fetchStrictAccounts(agentContext?: ToolExecutionContext): Promise<IntegrationAccount[]> {
    try {
      const accounts = await this.port().getAccounts(BirchAccountResolver.INTEGRATION_ID, {
        strict: true,
        ...(agentContext ? { agentContext } : {}),
      });
      return Array.isArray(accounts) ? accounts : [];
    } catch (error) {
      if (error instanceof BirchError) throw error;
      throw this.sanitizer.sanitizeError(error, 'Unable to read Birch account metadata from Vault.');
    }
  }

  private port(): BirchIntegrationAccountPort {
    return this.accountsPort ?? getIntegrationService();
  }
}
