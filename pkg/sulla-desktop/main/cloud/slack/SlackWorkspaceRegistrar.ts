// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash } from 'node:crypto';
import { getIntegrationService, type IntegrationService } from '@pkg/agent/services/IntegrationService';
import { SlackAccountResolver } from '@pkg/agent/integrations/slack/SlackAccountResolver';
import { BrokerSlackApiTransport } from '@pkg/agent/integrations/slack/BrokerSlackApiTransport';
import { SlackSystemContextIssuer } from '@pkg/agent/integrations/slack/SlackSystemContextIssuer';
import { SlackWebApiClient } from '@pkg/agent/integrations/slack/SlackWebApiClient';
import type { SlackWorkspaceAccountRegistry } from '@pkg/agent/channels/SlackWorkspaceAccountRegistry';
import type { SlackCloudClient } from './SlackCloudClient';

export interface SlackWorkspaceRegistrationStatus {
  signingSecretConfigured: boolean;
  workspaceRegistered: boolean;
  lastRegistrationError?: string;
}
interface WarningLogger { warn(message: string, detail?: unknown): void; info(message: string, detail?: unknown): void }
interface SlackSigningSecretReader { read(accountId: string): Promise<string | undefined> }

/** Reads the optional integration credential through the integration service without logging it. */
export class IntegrationServiceSlackSigningSecretReader implements SlackSigningSecretReader {
  constructor(private readonly integrations: Pick<IntegrationService, 'getIntegrationValue'>) {}
  async read(accountId: string): Promise<string | undefined> {
    const value = await this.integrations.getIntegrationValue('slack', 'signing_secret', accountId);
    return typeof value?.value === 'string' && value.value.trim() ? value.value.trim() : undefined;
  }
}

/** Registers each credential-capable Slack workspace and detects signing-secret changes without retaining plaintext. */
export class SlackWorkspaceRegistrar {
  private readonly api: SlackWebApiClient;
  private readonly registeredSecretHashes = new Map<string, string>();
  private readonly registeringAccounts = new Set<string>();
  private readonly warnedReasons = new Set<string>();
  private signingSecretConfigured = false;
  private lastRegistrationError: string | undefined;

  constructor(
    private readonly cloud: SlackCloudClient,
    private readonly accountsByTeam: SlackWorkspaceAccountRegistry,
    private readonly integrations: Pick<IntegrationService, 'getAccounts' | 'getIntegrationValue'> = getIntegrationService(),
    private readonly issuer: Pick<SlackSystemContextIssuer, 'issue'> = new SlackSystemContextIssuer(),
    api?: SlackWebApiClient,
    private readonly secrets: SlackSigningSecretReader = new IntegrationServiceSlackSigningSecretReader(integrations),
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
        const signingSecret = await this.readSigningSecret(account.account_id);
        this.signingSecretConfigured = this.signingSecretConfigured || Boolean(signingSecret);
        if (!signingSecret) this.warnOnce(`${account.account_id}:signing_secret_missing`, 'signing_secret_missing', account.account_id);
        const signingSecretHash = this.fingerprint(signingSecret);
        if (this.registeredSecretHashes.get(account.account_id) === signingSecretHash) {
          this.warnOnce(`${account.account_id}:already_registered`, 'workspace_already_registered', account.account_id);
          continue;
        }
        const context = await this.issuer.issue(account.account_id);
        const auth = await this.api.authTest(context, account.account_id);
        const teamId = typeof auth.team_id === 'string' ? auth.team_id : '';
        const botId = typeof auth.bot_id === 'string' ? auth.bot_id : '';
        if (teamId) this.accountsByTeam.register(teamId, account.account_id, botId || undefined);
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
        const result = await this.cloud.registerWorkspace(apiAppId, teamId, signingSecret);
        if (signingSecret && !result.signingSecretStored) {
          this.lastRegistrationError = 'signing_secret_not_stored';
          this.warnOnce(`${account.account_id}:signing_secret_not_stored`, 'signing_secret_not_stored', account.account_id);
          continue;
        } else {
          this.lastRegistrationError = undefined;
        }
        this.registeredSecretHashes.set(account.account_id, signingSecretHash);
        this.logger.info('[SlackWorkspaceRegistrar] workspace_registered', {
          teamId,
          accountId: account.account_id,
          signingSecretConfigured: Boolean(signingSecret),
          signingSecretStored: result.signingSecretStored,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'workspace_claimed') {
          this.registeredSecretHashes.set(account.account_id, this.fingerprint(undefined));
          this.lastRegistrationError = undefined;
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
    return {
      signingSecretConfigured: this.signingSecretConfigured,
      workspaceRegistered: this.registeredSecretHashes.size > 0,
      ...(this.lastRegistrationError ? { lastRegistrationError: this.lastRegistrationError } : {}),
    };
  }

  private async readSigningSecret(accountId: string): Promise<string | undefined> {
    try { return await this.secrets.read(accountId) }
    catch (error) {
      this.warnOnce(`${accountId}:signing_secret_unavailable`, 'signing_secret_unavailable', accountId, error);
      return undefined;
    }
  }

  private fingerprint(secret: string | undefined): string {
    return secret ? createHash('sha256').update(secret, 'utf8').digest('hex') : 'none';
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
