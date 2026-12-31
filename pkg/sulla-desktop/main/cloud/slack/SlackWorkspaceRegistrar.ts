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
import type { SlackWorkspaceRegistrationSnapshot } from './SlackRegistrationScheduler';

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
    private readonly integrations: Pick<IntegrationService, 'getActiveAccountId' | 'getAccounts'> & Partial<Pick<IntegrationService, 'getIntegrationValue' | 'getIntegrationAccountRevision'>> = getIntegrationService(),
    private readonly issuer: Pick<SlackSystemContextIssuer, 'issue'> = new SlackSystemContextIssuer(),
    api?: SlackWebApiClient,
    private readonly logger: WarningLogger = console,
    private readonly onStatusChanged: () => void = () => {},
  ) {
    this.api = api ?? new SlackWebApiClient(new BrokerSlackApiTransport(), new SlackAccountResolver(integrations));
  }

  async registerConnectedWorkspaces(accountIds?: readonly string[], forceAccountIds: ReadonlySet<string> = new Set()): Promise<void> {
    let accounts: Awaited<ReturnType<IntegrationService['getAccounts']>>;
    try { accounts = await this.integrations.getAccounts('slack') }
    catch (error) {
      this.globalRegistrationError = { reason: 'account_list_failed', sequence: ++this.errorSequence };
      this.publishStatusChange();
      this.warnOnce('all:account_list_failed', 'account_list_failed', undefined, error);
      return;
    }
    this.globalRegistrationError = undefined;
    this.publishStatusChange();
    if (!accounts.length) {
      this.warnOnce('none:no_slack_accounts', 'no_slack_accounts');
      return;
    }
    for (const account of accounts) {
      if (accountIds && !accountIds.includes(account.account_id)) continue;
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
        secretFingerprint = await this.registrationCredentialFingerprint(account.account_id);
        const prior = this.registeredAccounts.get(account.account_id);
        if (!forceAccountIds.has(account.account_id) && prior && secretFingerprint !== undefined && prior.secretFingerprint === secretFingerprint) {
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
        this.publishStatusChange();
        if (!result.signingSecretStored) {
          this.warnOnce(`${account.account_id}:signing_secret_missing`, 'signing_secret_missing', account.account_id);
        }
        this.logger.info('[SlackWorkspaceRegistrar] workspace_registered', {
          accountId: account.account_id,
          reason: result.signingSecretStored ? 'registered' : 'signing_secret_missing',
        });
      } catch (error) {
        const cloudError = error instanceof Error ? error.message : '';
        const reason = ['workspace_claimed', 'ownership_mismatch', 'slack_verification_unavailable', 'verification_unavailable'].includes(cloudError)
          ? cloudError
          : 'registration_failed';
        if (reason === 'workspace_claimed' || reason === 'ownership_mismatch') {
          this.recordFailure(account.account_id, reason, secretFingerprint);
          this.warnOnce(`${account.account_id}:${reason}`, reason, account.account_id, error);
          continue;
        }
        this.recordFailure(account.account_id, reason, secretFingerprint);
        this.logger.warn('[SlackWorkspaceRegistrar] workspace_registration_failed', {
          reason,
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

  registrationSnapshots(): SlackWorkspaceRegistrationSnapshot[] {
    return [...this.registeredAccounts].map(([accountId, registration]) => ({
      accountId,
      registered: registration.registered,
      ...(registration.lastRegistrationError ? { lastRegistrationError: registration.lastRegistrationError } : {}),
    }));
  }

  globalRegistrationFailure(): string | undefined {
    return this.globalRegistrationError?.reason;
  }

  private async registrationCredentialFingerprint(accountId: string): Promise<string | undefined> {
    if (this.integrations.getIntegrationValue) {
      try {
        const value = await this.integrations.getIntegrationValue('slack', 'signing_secret', accountId);
        return `secret:${ createHash('sha256').update(value?.value ?? '').digest('hex') }`;
      } catch {
        // Container Vault never releases signing_secret to Desktop; fall back to its metadata revision below.
      }
    }
    if (this.integrations.getIntegrationAccountRevision) {
      try {
        const revision = await this.integrations.getIntegrationAccountRevision('slack', accountId);
        if (typeof revision === 'number' && Number.isSafeInteger(revision)) return `vault-revision:${ revision }`;
      } catch { /* Explicit credential-change triggers still force a check if metadata is unavailable. */ }
    }
    return undefined;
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
    this.publishStatusChange();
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

  private publishStatusChange(): void {
    try { this.onStatusChanged() }
    catch { /* Status broadcasts must not interrupt Vault or Cloud registration. */ }
  }
}
