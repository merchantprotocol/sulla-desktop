// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { getIntegrationService, type IntegrationService } from '@pkg/agent/services/IntegrationService';
import { createHash } from 'crypto';
import { SlackAccountResolver } from '@pkg/agent/integrations/slack/SlackAccountResolver';
import { BrokerSlackApiTransport } from '@pkg/agent/integrations/slack/BrokerSlackApiTransport';
import { SlackSystemContextIssuer } from '@pkg/agent/integrations/slack/SlackSystemContextIssuer';
import { SlackWebApiClient } from '@pkg/agent/integrations/slack/SlackWebApiClient';
import type { SlackWorkspaceAccountRegistry } from '@pkg/agent/channels/SlackWorkspaceAccountRegistry';
import type { SlackCloudClient, SlackWorkspaceClaimStatus } from './SlackCloudClient';

export interface SlackWorkspaceRegistrationStatus {
  signingSecretConfigured: boolean;
  workspaceRegistered: boolean;
  claimStatus: SlackWorkspaceClaimStatus;
  lastRegistrationError?: string;
}
interface WarningLogger { warn(message: string, detail?: unknown): void; info(message: string, detail?: unknown): void }
interface RegisteredWorkspace {
  registeredAt: number;
  registered: boolean;
  signingSecretStored: boolean;
  claimStatus: SlackWorkspaceClaimStatus;
  secretFingerprint?: string;
  lastRegistrationError?: string;
  errorSequence?: number;
}
/** Registers each credential-capable Slack workspace and detects signing-secret changes without retaining plaintext. */
export class SlackWorkspaceRegistrar {
  private static readonly REGISTERED_CACHE_MS = 5 * 60 * 1000;
  private static readonly FAILED_CACHE_MS = 60_000;
  private readonly api: SlackWebApiClient;
  private readonly registeredAccounts = new Map<string, RegisteredWorkspace>();
  private readonly registeringAccounts = new Set<string>();
  private readonly warnedReasons = new Set<string>();
  private errorSequence = 0;
  private globalRegistrationError: { reason: string; sequence: number } | undefined;

  constructor(
    private readonly cloud: SlackCloudClient,
    private readonly accountsByTeam: SlackWorkspaceAccountRegistry,
    private readonly integrations: Pick<IntegrationService, 'getActiveAccountId' | 'getAccounts'> & Partial<Pick<IntegrationService, 'getIntegrationValue'>> = getIntegrationService(),
    private readonly issuer: Pick<SlackSystemContextIssuer, 'issue'> = new SlackSystemContextIssuer(),
    api?: SlackWebApiClient,
    private readonly logger: WarningLogger = console,
  ) {
    this.api = api ?? new SlackWebApiClient(new BrokerSlackApiTransport(), new SlackAccountResolver(integrations));
  }

  async registerConnectedWorkspaces(): Promise<void> {
    let accounts: Awaited<ReturnType<IntegrationService['getAccounts']>>;
    try { accounts = await this.integrations.getAccounts('slack') }
    catch (error) {
      this.globalRegistrationError = { reason: 'account_list_failed', sequence: ++this.errorSequence };
      this.warnOnce('all:account_list_failed', 'account_list_failed', undefined, error);
      return;
    }
    this.globalRegistrationError = undefined;
    if (!accounts.length) {
      this.warnOnce('none:no_slack_accounts', 'no_slack_accounts');
      return;
    }
    for (const account of accounts) {
      if (account.credentialRequired === false) {
        this.warnOnce(`${account.account_id}:credential_not_required`, 'credential_not_required', account.account_id);
        continue;
      }
      if (!account.connected) {
        // Explicit connection_status=false currently masks a present bot_token in Vault metadata.
        this.warnOnce(`${account.account_id}:connection_status_false`, 'connection_status_false_credential_account_attempted', account.account_id);
      }
      if (this.registeringAccounts.has(account.account_id)) {
        this.warnOnce(`${account.account_id}:registration_in_progress`, 'registration_in_progress', account.account_id);
        continue;
      }
      this.registeringAccounts.add(account.account_id);
      let secretFingerprint: string | undefined;
      try {
        secretFingerprint = await this.signingSecretFingerprint(account.account_id);
        const prior = this.registeredAccounts.get(account.account_id);
        if (prior && secretFingerprint !== undefined && prior.secretFingerprint === secretFingerprint) {
          const ageMs = Date.now() - prior.registeredAt;
          if ((prior.registered && ageMs < SlackWorkspaceRegistrar.REGISTERED_CACHE_MS) ||
              (!prior.registered && ageMs < SlackWorkspaceRegistrar.FAILED_CACHE_MS)) {
            continue;
          }
        }
        const context = await this.issuer.issue(account.account_id);
        const auth = await this.api.authTest(context, account.account_id);
        const teamId = typeof auth.team_id === 'string' ? auth.team_id : '';
        const botUserId = typeof auth.user_id === 'string' ? auth.user_id : '';
        const botId = typeof auth.bot_id === 'string' ? auth.bot_id : '';
        if (teamId) this.accountsByTeam.register(teamId, account.account_id, botUserId || undefined, botId || undefined);
        if (!teamId) {
          this.skip('missing_team_id', account.account_id, secretFingerprint);
          continue;
        }
        if (!botId) {
          this.skip('missing_bot_id', account.account_id, secretFingerprint);
          continue;
        }
        const bot = await this.api.botsInfo(botId, context, account.account_id);
        const apiAppId = typeof bot.bot?.app_id === 'string' ? bot.bot.app_id : '';
        if (!apiAppId) {
          this.skip('missing_app_id', account.account_id, secretFingerprint);
          continue;
        }
        const result = await this.cloud.registerWorkspace(apiAppId, teamId, account.account_id);
        this.registeredAccounts.set(account.account_id, {
          registeredAt: Date.now(),
          registered: true,
          signingSecretStored: result.signingSecretStored,
          claimStatus: result.claimStatus ?? 'unknown',
          ...(secretFingerprint !== undefined ? { secretFingerprint } : {}),
          ...(!result.signingSecretStored ? {
            lastRegistrationError: 'signing_secret_missing',
            errorSequence: ++this.errorSequence,
          } : {}),
        });
        if (!result.signingSecretStored) {
          this.warnOnce(`${account.account_id}:signing_secret_missing`, 'signing_secret_missing', account.account_id);
        }
        this.logger.info('[SlackWorkspaceRegistrar] workspace_registered', {
          teamId,
          accountId: account.account_id,
          signingSecretConfigured: result.signingSecretStored,
          signingSecretStored: result.signingSecretStored,
        });
      } catch (error) {
        const cloudError = error instanceof Error ? error.message : '';
        if (['workspace_claimed', 'ownership_mismatch', 'slack_verification_unavailable'].includes(cloudError)) {
          this.recordFailure(account.account_id, cloudError, secretFingerprint);
          this.warnOnce(`${account.account_id}:${cloudError}`, cloudError, account.account_id);
          continue;
        }
        this.recordFailure(account.account_id, 'registration_failed', secretFingerprint);
        this.logger.warn('[SlackWorkspaceRegistrar] workspace_registration_failed', {
          reason: 'registration_failed',
          accountId: account.account_id,
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      } finally {
        this.registeringAccounts.delete(account.account_id);
      }
    }
  }

  status(): SlackWorkspaceRegistrationStatus {
    const registrations = [...this.registeredAccounts.values()];
    const claimedWorkspaces = registrations.filter(registration => registration.registered);
    const latestError = registrations
      .filter(registration => registration.lastRegistrationError)
      .sort((left, right) => (right.errorSequence ?? 0) - (left.errorSequence ?? 0))[0];
    const lastRegistrationError = this.globalRegistrationError &&
      (!latestError || this.globalRegistrationError.sequence > (latestError.errorSequence ?? 0))
      ? this.globalRegistrationError.reason
      : latestError?.lastRegistrationError;
    const claimStatus: SlackWorkspaceClaimStatus = claimedWorkspaces.some(registration => registration.claimStatus === 'pending')
      ? 'pending'
      : claimedWorkspaces.length > 0 && claimedWorkspaces.every(registration => registration.claimStatus === 'verified')
        ? 'verified'
        : 'unknown';
    return {
      signingSecretConfigured: registrations.some(registration => registration.signingSecretStored),
      workspaceRegistered: claimedWorkspaces.length > 0,
      claimStatus,
      ...(lastRegistrationError ? { lastRegistrationError } : {}),
    };
  }

  private async signingSecretFingerprint(accountId: string): Promise<string | undefined> {
    if (!this.integrations.getIntegrationValue) return undefined;
    try {
      const value = await this.integrations.getIntegrationValue('slack', 'signing_secret', accountId);
      return createHash('sha256').update(value?.value ?? '').digest('hex');
    } catch {
      // If Vault cannot provide a fingerprint, bypass the cache instead of reusing stale registration state.
      return undefined;
    }
  }

  private recordFailure(accountId: string, reason: string, secretFingerprint?: string): void {
    this.registeredAccounts.set(accountId, {
      registeredAt: Date.now(),
      registered: false,
      signingSecretStored: false,
      claimStatus: 'unknown',
      ...(secretFingerprint !== undefined ? { secretFingerprint } : {}),
      lastRegistrationError: reason,
      errorSequence: ++this.errorSequence,
    });
  }

  private skip(reason: string, accountId: string, secretFingerprint?: string): void {
    this.recordFailure(accountId, reason, secretFingerprint);
    this.warnOnce(`${accountId}:${reason}`, reason, accountId);
  }

  private warnOnce(key: string, reason: string, accountId?: string, error?: unknown): void {
    if (this.warnedReasons.has(key)) return;
    this.warnedReasons.add(key);
    const message = reason === 'signing_secret_missing'
      ? '[SlackWorkspaceRegistrar] signing_secret_missing; Slack messages may not be received'
      : '[SlackWorkspaceRegistrar] workspace_registration_skipped';
    this.logger.warn(message, {
      reason,
      ...(accountId ? { accountId } : {}),
      ...(error ? { errorName: error instanceof Error ? error.name : 'unknown' } : {}),
    });
  }
}
