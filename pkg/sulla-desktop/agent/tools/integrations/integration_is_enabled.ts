// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { integrations } from '../../integrations/catalog';
import { getIntegrationService } from '../../services/IntegrationService';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';
import { WebsiteAccountVisibility } from './WebsiteAccountVisibility';

import { getExtensionService } from '@pkg/agent/services/ExtensionService';

/**
 * Integration Is Enabled Tool - Worker class for execution
 */
export class IntegrationIsEnabledWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly websiteAccounts: WebsiteAccountVisibility = new WebsiteAccountVisibility(credentialAccess),
  ) { super() }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const { account_type } = input;

    try {
      const service = getIntegrationService();
      const baseIntegrations = integrations;

      const extensionService = getExtensionService();
      await extensionService.initialize();

      const extensionIntegrations = extensionService.getExtensionIntegrations();
      const mergedIntegrations = { ...baseIntegrations };
      for (const extInt of extensionIntegrations) {
        mergedIntegrations[extInt.id] = extInt;
      }

      const catalogEntry = mergedIntegrations[account_type];
      if (!catalogEntry) {
        return {
          successBoolean: false,
          responseString: `Integration "${ account_type }" not found in the catalog. Available integrations: ${ Object.keys(mergedIntegrations).join(', ') }`,
        };
      }

      await service.initialize();

      const agentId = this.credentialAccess.agentIdFrom(this.state?.metadata, this.executionContext);
      // Website status is derived from the scoped list, so a locked or unavailable vault must
      // surface as an error instead of a successful "Enabled: No".
      const accounts = await service.getAccounts(account_type, { audience: 'agent', agentContext: this.executionContext });
      const visibleAccounts = await this.websiteAccounts.visibleAccounts(service, account_type, accounts, agentId, this.executionContext);
      const anyConnected = account_type === 'website'
        ? visibleAccounts.some(account => account.connected)
        : await service.isAnyAccountConnected(account_type, { agentContext: this.executionContext });
      const activeAccount = visibleAccounts.find(account => account.active && account.humanItem !== true);
      const activeAccountId = account_type === 'website'
        ? activeAccount?.account_id ?? '(none)'
        : await service.getActiveAccountId(account_type, { agentContext: this.executionContext });
      const status = activeAccount
        ? await service.getConnectionStatus(account_type, activeAccountId, { agentContext: this.executionContext })
        : { connected_at: undefined, last_sync_at: undefined };

      let responseString = `Integration: ${ account_type } (${ catalogEntry.name })
Enabled: ${ anyConnected ? 'Yes' : 'No' }
Active account: ${ activeAccountId }
Connected at: ${ status.connected_at ? new Date(status.connected_at).toLocaleString() : 'Never' }
Last sync at: ${ status.last_sync_at ? new Date(status.last_sync_at).toLocaleString() : 'Never' }`;

      if (visibleAccounts.length > 1 || (account_type === 'website' && visibleAccounts.some(account => account.humanItem === true))) {
        responseString += `\n\nAccounts (${ visibleAccounts.length }):`;
        for (const acct of visibleAccounts) {
          if (this.websiteAccounts.isHumanWebsiteLogin(account_type, acct)) {
            responseString += `\n- ${ await this.websiteAccounts.humanAccountSummary(service, acct, this.executionContext) }`;
            continue;
          }
          const marker = acct.active ? ' ★ ACTIVE' : '';
          responseString += `\n- ${ acct.label } (${ acct.account_id }) | ${ acct.connected ? 'Connected' : 'Disconnected' }${ marker }`;
        }
      }

      return {
        successBoolean: true,
        responseString,
      };
    } catch (error) {
      if (account_type !== 'website' && error instanceof Error) {
        return {
          successBoolean: false,
          responseString: `Error checking integration status: ${ error.message }`,
        };
      } else {
        return {
          successBoolean: false,
          responseString: 'Error checking integration status: Unknown error',
        };
      }
    }
  }
}
