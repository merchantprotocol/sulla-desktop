// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { configuredVaultBrokerProvider, type VaultBrokerServiceProvider } from '../../../vault-broker';
import { getIntegrationService } from '../../services/IntegrationService';
import { VaultAskFirstApprovalBridge } from '../../services/VaultAskFirstApprovalBridge';
import type { VaultAskFirstExecutor } from '../../services/VaultAskFirstApprovalTypes';
import type { SlackApiTransport, SlackApiTransportRequest, SlackApiTransportResponse } from './SlackApiTransport';
import { SlackWebApiRequestSerializer } from './SlackWebApiRequestSerializer';

type SlackAccountSource = Pick<ReturnType<typeof getIntegrationService>, 'getAccounts'>;
type CredentialBrokerSource = Pick<VaultBrokerServiceProvider, 'requireConfiguredCredentialBroker'>;

/** Sends Slack Web API calls through the vault broker; the bot token never leaves the vault. */
export class BrokerSlackApiTransport implements SlackApiTransport {
  constructor(
    private readonly brokers: CredentialBrokerSource = configuredVaultBrokerProvider,
    private readonly accounts: () => SlackAccountSource = getIntegrationService,
    private readonly approvalBridge: VaultAskFirstExecutor = VaultAskFirstApprovalBridge.createDesktop(),
    private readonly serializer: SlackWebApiRequestSerializer = new SlackWebApiRequestSerializer(),
  ) {}

  async call(input: SlackApiTransportRequest): Promise<SlackApiTransportResponse> {
    const accounts = await this.accounts().getAccounts('slack');
    if (!accounts.some(candidate => candidate.account_id === input.accountId)) throw new Error(`Unknown Slack account: ${ input.accountId }`);
    if (!input.executionContext || input.executionContext.credential_scope?.integration_id !== 'slack' || input.executionContext.credential_scope.account_id !== input.accountId) {
      throw new Error('slack.web-api requires a signed credential scope for the requested Slack account');
    }
    const serialized = this.serializer.serialize(input.method, input.body);
    const broker = this.brokers.requireConfiguredCredentialBroker();
    const executionContext = input.executionContext;
    const url = `https://slack.com/api/${ serialized.method }`;
    const signal = (input as SlackApiTransportRequest & { signal?: AbortSignal }).signal;
    const result = await this.approvalBridge.executeWithApproval({
      conversationId:   executionContext.thread_id,
      toolName:         'slack_api',
      integrationLabel: 'Slack',
      signal,
      fallbackRequest:  {
        method: serialized.httpMethod,
        url,
        ref: { integrationId: 'slack', accountId: input.accountId },
      },
      execute: approvalId => {
        const request = broker.requestFor(executionContext, {
          operation:    'slack.web-api',
          ref:          { integrationId: 'slack', accountId: input.accountId },
          url,
          method:       serialized.httpMethod,
          headers:      { 'content-type': serialized.contentType },
          body:         serialized.body,
          injections:   [{ field: 'bot_token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
          responseType: 'json',
          ...(approvalId ? { approvalId } : {}),
        });
        return signal ? broker.execute(request, signal) : broker.execute(request);
      },
    });
    return { status: result.status, body: (result.body ?? {}) as Record<string, any> };
  }
}
