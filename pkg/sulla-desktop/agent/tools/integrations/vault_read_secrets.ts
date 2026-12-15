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
 * Integration Get Credentials Tool - Worker class for execution
 * Returns credentials for ALL accounts of a given integration.
 * The default account is marked with ★ DEFAULT.
 */
export class IntegrationGetCredentialsWorker extends BaseTool {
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

    try {
      if (!this.executionContext) throw new Error('Vault reads require a verified execution context');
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

      // List all accounts for this integration this agent may know about
      const agentId = this.credentialAccess.agentIdFrom(this.state?.metadata, this.executionContext);
      const metadataOptions = { strict: account_type === 'website', agentContext: this.executionContext };
      const accounts = await this.websiteAccounts.visibleAccounts(service, account_type,
        await service.getAccounts(account_type, { ...metadataOptions, audience: 'agent' }), agentId, this.executionContext);
      const catalogProperties = catalogEntry.properties ?? [];
      const secretKeys = new Set(catalogProperties.filter(p => p.type === 'password').map(p => p.key));

      let responseString = `Integration: ${ account_type } (${ catalogEntry.name })\n`;

      if (accounts.length === 0) {
        responseString += `No accounts configured.\n\nExpected credentials:\n`;
        catalogProperties.forEach(prop => {
          responseString += `- ${ prop.title } (${ prop.key }): [NOT SET] (${ prop.required ? 'Required' : 'Optional' })\n`;
        });

        return {
          successBoolean: true,
          responseString,
        };
      }

      responseString += `Accounts: ${ accounts.length }\n\n`;

      for (const acct of accounts) {
        const status = await service.getConnectionStatus(account_type, acct.account_id, metadataOptions);
        const formValues = await service.getFormValues(account_type, acct.account_id, metadataOptions);
        const credentialRead = await service.getAgentCredentialValues(account_type, acct.account_id, this.executionContext);

        // Display metadata and authorized values use separate Vault responses.
        const storedValues: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const fv of formValues) {
          storedValues[fv.property] = fv.value;
        }
        Object.assign(storedValues, credentialRead.values);

        // Vault is authoritative: it checks the persisted item policy, including owner-only,
        // agent allow-list, expiry and access level. A stale display field cannot raise access.
        const llmAccess = credentialRead.accessLevel;

        // If access is 'none', skip this account entirely
        if (llmAccess === 'none') {
          const defaultMarker = acct.active ? ' ★ DEFAULT' : '';
          responseString += `--- Account: ${ acct.label } (${ acct.account_id })${ defaultMarker } ---\n`;
          responseString += `[VAULT PROTECTED] — AI access is set to "none" for this account.\n\n`;
          continue;
        }

        const defaultMarker = acct.active ? ' ★ DEFAULT' : '';
        responseString += `--- Account: ${ acct.label } (${ acct.account_id })${ defaultMarker } ---\n`;
        responseString += `Enabled: ${ status.connected ? 'Yes' : 'No' }\n`;
        responseString += `Connected at: ${ status.connected_at ? new Date(status.connected_at).toLocaleString() : 'Never' }\n`;
        responseString += `Last sync at: ${ status.last_sync_at ? new Date(status.last_sync_at).toLocaleString() : 'Never' }\n`;
        responseString += `AI Access: ${ llmAccess }\n`;
        responseString += `Credentials:\n`;

        const renderedProperties = new Set<string>();
        catalogProperties.forEach(prop => {
          // Skip llm_access from display — it's shown in the header above
          if (prop.key === 'llm_access') return;

          renderedProperties.add(prop.key);
          const hasValue = Object.hasOwn(storedValues, prop.key) && storedValues[prop.key] !== '';
          const hasCredential = credentialRead.credentialProperties.includes(prop.key);
          let displayValue = '[NOT SET]';
          if (secretKeys.has(prop.key) || hasCredential) {
            if (llmAccess === 'full' && hasValue) {
              displayValue = storedValues[prop.key];
            } else if (hasCredential) {
              displayValue = llmAccess === 'autofill'
                ? '[VAULT PROTECTED — use vault/autofill tool to fill this]'
                : '[VAULT PROTECTED]';
            }
          } else if (hasValue) {
            displayValue = storedValues[prop.key];
          }
          responseString += `- ${ prop.title } (${ prop.key }): ${ displayValue } (${ prop.required ? 'Required' : 'Optional' })\n`;
        });

        for (const property of credentialRead.credentialProperties) {
          if (renderedProperties.has(property)) continue;
          const hasValue = Object.hasOwn(credentialRead.values, property) && credentialRead.values[property] !== '';
          const displayValue = llmAccess === 'full' && hasValue
            ? credentialRead.values[property]
            : llmAccess === 'autofill'
              ? '[VAULT PROTECTED — use vault/autofill tool to fill this]'
              : '[VAULT PROTECTED]';
          responseString += `- ${ property } (${ property }): ${ displayValue } (Optional)\n`;
        }

        responseString += `\n`;
      }

      responseString += `Use vault/set_active_account to change which account is the default.`;

      return {
        successBoolean: true,
        responseString,
      };
    } catch (error) {
      if (account_type !== 'website' && error instanceof Error) {
        return {
          successBoolean: false,
          responseString: `Error retrieving integration credentials: ${ error.message }`,
        };
      } else {
        return {
          successBoolean: false,
          responseString: 'Error retrieving integration credentials: Unknown error',
        };
      }
    }
  }
}
