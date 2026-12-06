// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getIntegrationService } from '../../services/IntegrationService';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';
import { WebsiteAccountVisibility } from './WebsiteAccountVisibility';

/**
 * Set Active Integration Account Tool
 * Allows the LLM to pick which account to use for a multi-account integration.
 * After setting the active account, all subsequent tool calls for that integration
 * will automatically use the active account's credentials.
 */
export class SetActiveIntegrationAccountWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly websiteAccounts: WebsiteAccountVisibility = new WebsiteAccountVisibility(credentialAccess),
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const { account_type, account_id } = input;

    if (!account_type || !account_id) {
      return {
        successBoolean: false,
        responseString: 'Both account_type and account_id are required.',
      };
    }

    try {
      const service = getIntegrationService();
      await service.initialize();

      // Verify the account exists among the ones this agent may know about
      const agentId = this.credentialAccess.agentIdFrom(this.state?.metadata, this.executionContext);
      const accounts = await this.websiteAccounts.visibleAccounts(service, account_type, await service.getAccounts(account_type, { audience: 'agent', agentContext: this.executionContext }), agentId, this.executionContext);
      const account = accounts.find(a => a.account_id === account_id);

      if (!account) {
        const available = await Promise.all(accounts.map(a => this.websiteAccounts.isHumanWebsiteLogin(account_type, a)
          ? this.websiteAccounts.humanAccountSummary(service, a, this.executionContext)
          : `${ a.account_id } (${ a.label })`));
        // An unknown website ID may be a private legacy handle. Don't echo it.
        const requested = account_type === 'website' ? 'Website account' : `Account "${ account_id }"`;
        return {
          successBoolean: false,
          responseString: `${ requested } not found for integration "${ account_type }". Available accounts: ${ available.join(', ') || 'none' }`,
        };
      }

      if (this.websiteAccounts.isHumanWebsiteLogin(account_type, account)) {
        const summary = await this.websiteAccounts.humanAccountSummary(service, account, this.executionContext);
        return {
          successBoolean: false,
          responseString: `${ summary } can't be the default website login. Use vault/autofill with the site origin instead.`,
        };
      }

      // The default is shared by every agent, so a website login limited to some agents can't be it.
      if (account_type === 'website' && !await this.websiteAccounts.sharedWithEveryAgent(service, account_id, account.humanItem === true, this.executionContext)) {
        return {
          successBoolean: false,
          responseString: `Account "${ account_id }" is limited to specific agents, so it can't be the default website login. Pass its account_id to vault/autofill instead.`,
        };
      }

      await service.setActiveAccount(account_type, account_id);

      return {
        successBoolean: true,
        responseString: `Active account for "${ account_type }" set to "${ account.label }" (${ account_id }). All subsequent tool calls for this integration will use this account's credentials.`,
      };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error setting active account: ${ account_type !== 'website' && error instanceof Error ? error.message : 'Unable to set active account' }`,
      };
    }
  }
}
