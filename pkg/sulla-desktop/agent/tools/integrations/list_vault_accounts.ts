// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getIntegrationService } from '../../services/IntegrationService';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';
import { WebsiteAccountVisibility } from './WebsiteAccountVisibility';

/**
 * List Integration Accounts Tool
 * Lists all accounts for a given integration, showing which one is active.
 * The LLM can then use vault/set_active_account to switch accounts.
 */
export class ListIntegrationAccountsWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly websiteAccounts: WebsiteAccountVisibility = new WebsiteAccountVisibility(credentialAccess),
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const { account_type } = input;

    if (!account_type) {
      return {
        successBoolean: false,
        responseString: 'account_type is required.',
      };
    }

    try {
      const service = getIntegrationService();
      await service.initialize();

      const agentId = this.credentialAccess.agentIdFrom(this.state?.metadata, this.executionContext);
      const accounts = await this.websiteAccounts.visibleAccounts(service, account_type,
        await service.getAccounts(account_type, { audience: 'agent', agentContext: this.executionContext }), agentId, this.executionContext);

      if (accounts.length === 0) {
        return {
          successBoolean: true,
          responseString: `No accounts configured for integration "${ account_type }".`,
        };
      }

      let responseString = `Accounts for "${ account_type }" (${ accounts.length }):\n`;
      for (const acct of accounts) {
        if (this.websiteAccounts.isHumanWebsiteLogin(account_type, acct)) {
          responseString += `- ${ await this.websiteAccounts.humanAccountSummary(service, acct, this.executionContext) }\n`;
          continue;
        }
        const activeMarker = acct.active ? ' ★ ACTIVE' : '';
        const connStatus = acct.connected ? 'Connected' : 'Disconnected';
        responseString += `- ${ acct.label } (account_id: "${ acct.account_id }") | ${ connStatus }${ activeMarker }\n`;
      }

      responseString += `\nTo switch accounts, use vault/set_active_account with account_type and account_id.`;

      if (account_type === 'website') responseString += '\nUse vault/autofill with the site origin for human-saved logins.';

      return {
        successBoolean: true,
        responseString,
      };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error listing accounts: ${ account_type !== 'website' && error instanceof Error ? error.message : 'Unable to list accounts' }`,
      };
    }
  }
}
