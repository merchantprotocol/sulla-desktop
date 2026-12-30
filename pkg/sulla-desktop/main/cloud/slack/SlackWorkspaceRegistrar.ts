// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { getIntegrationService, type IntegrationService } from '@pkg/agent/services/IntegrationService';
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
interface RegisteredWorkspace { registeredAt: number; registered: boolean; signingSecretStored: boolean; claimStatus: SlackWorkspaceClaimStatus }
/** Registers each credential-capable Slack workspace and detects signing-secret changes without retaining plaintext. */
export class SlackWorkspaceRegistrar {
  private readonly api: SlackWebApiClient;
  private readonly registeredAccounts = new Map<string, RegisteredWorkspace>();
  private readonly registeringAccounts = new Set<string>();
  private readonly warnedReasons = new Set<string>();
  private signingSecretConfigured = false;
  private lastRegistrationError: string | undefined;

  constructor(
    private readonly cloud: SlackCloudClient,
    private readonly accountsByTeam: SlackWorkspaceAccountRegistry,
    private readonly integrations: Pick<IntegrationService, 'getAccounts'> = getIntegrationService(),
    private readonly issuer: Pick<SlackSystemContextIssuer, 'issue'> = new SlackSystemContextIssuer(),
    api?: SlackWebApiClient,
    private readonly logger: WarningLogger = console,
  ) {
    this.api = api ?? new SlackWebApiClient(new BrokerSlackApiTransport(), new SlackAccountResolver(integrations));
  }

  async registerConnectedWorkspaces(): Promise<void> {
    this.signingSecretConfigured = false;
    let accounts: Awaited<ReturnType<IntegrationService['getAccounts']>>;
    try { accounts = await this.integrations.getAccounts('slack') }
    catch (error) {
      this.lastRegistrationError = 'account_list_failed';
      this.warnOnce('all:account_list_failed', 'account_list_failed', undefined, error);
      return;
    }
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
      try {
        const prior = this.registeredAccounts.get(account.account_id);
        if (prior && Date.now() - prior.registeredAt < 5 * 60 * 1000) {
          this.signingSecretConfigured = this.signingSecretConfigured || prior.signingSecretStored;
          continue;
        }
        const context = await this.issuer.issue(account.account_id);
        const auth = await this.api.authTest(context, account.account_id);
        const teamId = typeof auth.team_id === 'string' ? auth.team_id : '';
        const botUserId = typeof auth.user_id === 'string' ? auth.user_id : '';
        const botId = typeof auth.bot_id === 'string' ? auth.bot_id : '';
        if (teamId) this.accountsByTeam.register(teamId, account.account_id, botUserId || undefined, botId || undefined);
        if (!teamId) {
          this.skip('missing_team_id', account.account_id);
          continue;
        }
        if (!botId) {
          this.skip('missing_bot_id', account.account_id);
          continue;
        }
        const bot = await this.api.botsInfo(botId, context, account.account_id);
        const apiAppId = typeof bot.bot?.app_id === 'string' ? bot.bot.app_id : '';
        if (!apiAppId) {
          this.skip('missing_app_id', account.account_id);
          continue;
        }
        const result = await this.cloud.registerWorkspace(apiAppId, teamId, account.account_id);
        this.signingSecretConfigured = this.signingSecretConfigured || result.signingSecretStored;
        this.lastRegistrationError = undefined;
        this.registeredAccounts.set(account.account_id, {
          registeredAt: Date.now(),
          registered: true,
          signingSecretStored: result.signingSecretStored,
          claimStatus: result.claimStatus ?? 'unknown',
        });
        this.logger.info('[SlackWorkspaceRegistrar] workspace_registered', {
          teamId,
          accountId: account.account_id,
          signingSecretConfigured: result.signingSecretStored,
          signingSecretStored: result.signingSecretStored,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'workspace_claimed') {
          this.registeredAccounts.set(account.account_id, { registeredAt: Date.now(), registered: false, signingSecretStored: false, claimStatus: 'unknown' });
          this.lastRegistrationError = 'workspace_claimed';
          this.warnOnce(`${account.account_id}:workspace_claimed`, 'workspace_claimed', account.account_id);
          continue;
        }
        this.lastRegistrationError = 'registration_failed';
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
    const claimStatus: SlackWorkspaceClaimStatus = claimedWorkspaces.some(registration => registration.claimStatus === 'pending')
      ? 'pending'
      : claimedWorkspaces.length > 0 && claimedWorkspaces.every(registration => registration.claimStatus === 'verified')
        ? 'verified'
        : 'unknown';
    return {
      signingSecretConfigured: this.signingSecretConfigured,
      workspaceRegistered: claimedWorkspaces.length > 0,
      claimStatus,
      ...(this.lastRegistrationError ? { lastRegistrationError: this.lastRegistrationError } : {}),
    };
  }

  private skip(reason: string, accountId: string): void {
    this.lastRegistrationError = reason;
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
