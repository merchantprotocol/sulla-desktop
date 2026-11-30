// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AuthExpired, ProviderFailure, VaultLocked, VaultUnreachable, legacyProviderFailure } from '@pkg/agent/languagemodels/failures';
import { getIntegrationService } from '@pkg/agent/services/IntegrationService';
import { getServiceLifecycleManager } from '@pkg/agent/services/ServiceLifecycleManager';
import {
  clearPendingCredentialAccount,
  getPendingCredential,
  queuePendingCredential,
  type PendingCredential,
} from '@pkg/main/firstRun/pendingCredentials';

import type { OAuthTokenSet } from '../../../integrations/oauth';
import type { RawTokenCustody, TokenAccount, TokenMetadata } from './TokenCustody';
import { MemoryCredentialVaultPromoter } from './promote';

interface FirstRunCredentialStore {
  getPendingCredential(integrationId: string, accountId?: string): PendingCredential | undefined;
  queuePendingCredential(entry: PendingCredential): Promise<void>;
  clearPendingCredentialAccount(integrationId: string, accountId: string, expectedEntry?: PendingCredential): Promise<void>;
}

interface CodexAccountLookup {
  getActiveAccountId(integrationId: string, options?: { strict?: boolean }): Promise<string>;
}

interface CredentialPromoter {
  promote(entry: PendingCredential): Promise<void>;
}

interface VaultReadiness {
  isVaultReady(): boolean;
  isVaultUnlocked(): boolean;
}

export class FirstRunMemoryCustody implements RawTokenCustody {
  readonly kind = 'memory' as const;

  constructor(
    private readonly pendingCredentials: FirstRunCredentialStore = { getPendingCredential, queuePendingCredential, clearPendingCredentialAccount },
    private readonly promoter: CredentialPromoter = new MemoryCredentialVaultPromoter(),
    private readonly integrations: () => CodexAccountLookup = getIntegrationService,
    private readonly vaultReadiness: () => VaultReadiness = () => {
      const lifecycle = getServiceLifecycleManager();
      return {
        isVaultReady: () => lifecycle.serviceStatuses().some(({ name, status }) => name === 'vault' && status === 'ready'),
        isVaultUnlocked: () => lifecycle.isVaultUnlocked(),
      };
    },
  ) {}

  async store(account: TokenAccount, tokens: OAuthTokenSet): Promise<TokenMetadata> {
    const values = Object.fromEntries(Object.entries(tokens)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, typeof value === 'string' ? value : String(value)]));
    values.provider_id = account.providerId;
    await this.pendingCredentials.queuePendingCredential({ integrationId: account.integrationId, accountId: account.accountId, values, activate: true });
    return this.metadata(account, tokens);
  }

  async getRawTokens(integrationId: string, accountId: string): Promise<OAuthTokenSet | null> {
    const entry = this.pendingCredentials.getPendingCredential(integrationId, accountId);
    return entry ? entry.values as OAuthTokenSet : null;
  }

  async getMetadata(integrationId: string, accountId: string): Promise<TokenMetadata | null> {
    const tokens = await this.getRawTokens(integrationId, accountId);
    return tokens ? this.metadata({ integrationId, accountId, providerId: String(tokens.provider_id || '') }, tokens) : null;
  }

  async listRefreshable(): Promise<TokenMetadata[]> { return [] }
  async remove(): Promise<void> { /* pending entries are cleared by the first-run owner */ }

  /**
   * Ensure a first-run Codex account is in vault custody before a provider
   * lease is minted. Pending values are dropped only after the vault confirms
   * import; this call never returns token material to its caller.
   */
  async ensureCodexAccountInVault(): Promise<{ accountId: string }> {
    this.assertVaultAvailable();
    const entry = this.pendingCredentials.getPendingCredential('codex');
    if (!entry) {
      try {
        return { accountId: await this.integrations().getActiveAccountId('codex', { strict: true }) };
      } catch (error) {
        throw this.asCustodyFailure(error);
      }
    }
    if (typeof entry.values.access_token !== 'string' || !entry.values.access_token) {
      throw new AuthExpired('codex', { cause: new Error('First-run Codex sign-in has no access token') });
    }
    try {
      await this.promoter.promote(entry);
    } catch (error) {
      throw this.asCustodyFailure(error);
    }
    await this.pendingCredentials.clearPendingCredentialAccount('codex', entry.accountId, entry);
    return { accountId: entry.accountId };
  }

  private asCustodyFailure(error: unknown): ProviderFailure {
    if (error instanceof ProviderFailure) return error;
    const failure = error as { code?: unknown; status?: unknown; cause?: unknown } | null;
    if (failure && typeof failure === 'object' && (failure.code === 'vault_locked' || failure.status === 423)) {
      return new VaultLocked('vault', { status: 423, cause: error });
    }
    if (failure && typeof failure === 'object' && (
      failure.code === 'vault_unavailable' || failure.code === 'vault_unreachable' ||
      (typeof failure.status === 'number' && failure.status >= 500)
    )) {
      return new VaultUnreachable('vault', { status: 503, cause: error });
    }
    const code = String((error as { code?: unknown } | null)?.code ?? '').toUpperCase();
    const message = error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase();
    if (/^(ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT)$/.test(code) || /fetch failed|connection reset|service unavailable/.test(message)) {
      return new VaultUnreachable('vault', { cause: error });
    }
    if (/no local vault account is configured/.test(message)) return new AuthExpired('codex', { cause: error });
    return legacyProviderFailure('codex', error);
  }

  private assertVaultAvailable(): void {
    const readiness = this.vaultReadiness();
    if (!readiness.isVaultReady()) throw new VaultUnreachable('vault');
    if (!readiness.isVaultUnlocked()) throw new VaultLocked('vault');
  }

  private metadata(account: TokenAccount, tokens: OAuthTokenSet): TokenMetadata {
    return { ...account, expiresAt: Number(tokens.expires_at) || undefined, scope: tokens.scope, tokenType: tokens.token_type, refreshable: !!tokens.refresh_token };
  }
}
