// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { integrations } from '../../integrations/catalog';
import { getIntegrationService } from '../../services/IntegrationService';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { configuredVaultBrokerProvider } from '../../../vault-broker';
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
    const { account_type, account_id } = input;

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

      if (account_id !== undefined && (typeof account_id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(account_id))) {
        return { successBoolean: false, responseString: 'The selected integration account is invalid.' };
      }

      await service.initialize();

      // List all accounts for this integration this agent may know about
      const agentId = this.credentialAccess.agentIdFrom(this.state?.metadata, this.executionContext);
      const verifiedCaller = this.executionContext &&
        typeof this.executionContext.agent_id === 'string' &&
        /^[A-Za-z0-9_.:-]{1,128}$/.test(this.executionContext.agent_id) &&
        this.executionContext.agent_id === agentId
        ? this.executionContext
        : undefined;
      const metadataOptions = { strict: account_type === 'website', agentContext: this.executionContext };
      const visibleAccounts = await this.websiteAccounts.visibleAccounts(service, account_type,
        await service.getAccounts(account_type, { ...metadataOptions, audience: 'agent' }), agentId, this.executionContext);
      const accounts = account_id === undefined
        ? visibleAccounts
        : visibleAccounts.filter(acct => acct.account_id === account_id);
      const catalogProperties = catalogEntry.properties ?? [];
      const catalogPropertyNames = new Set([...catalogProperties.map(prop => prop.key), 'llm_access']);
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

        // Build a map of property key -> stored value
        const storedValues: Record<string, string> = {};
        for (const fv of formValues) {
          storedValues[fv.property] = fv.value;
        }

        // Check LLM access level for this account
        const llmAccess = this.credentialAccess.levelFor({ storedLevel: storedValues['llm_access'], agentId });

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

        catalogProperties.forEach(prop => {
          // Skip llm_access from display — it's shown in the header above
          if (prop.key === 'llm_access') return;

          const hasValue = prop.key in storedValues;
          let displayValue = '[NOT SET]';
          if (hasValue || (secretKeys.has(prop.key) && llmAccess !== 'full' && status.connected)) {
            const raw = String(storedValues[prop.key]);

            // Apply LLM access restrictions
            if (llmAccess === 'metadata') {
              // Metadata-only: show non-secret fields, mask secrets
              if (secretKeys.has(prop.key)) {
                displayValue = '[VAULT PROTECTED]';
              } else {
                displayValue = raw;
              }
            } else if (llmAccess === 'autofill') {
              // Autofill: same as metadata — agent can trigger autofill but not see passwords
              if (secretKeys.has(prop.key)) {
                displayValue = '[VAULT PROTECTED — use vault/autofill tool to fill this]';
              } else {
                displayValue = raw;
              }
            } else {
              // Full access returns the Vault value without a second masking layer.
              displayValue = raw;
            }
          }
          responseString += `- ${ prop.title } (${ prop.key }): ${ displayValue } (${ prop.required ? 'Required' : 'Optional' })\n`;
        });

        if (verifiedCaller && account_id !== undefined) {
          try {
            const presence = await configuredVaultBrokerProvider.requireConfiguredCredentialBroker()
              .integrationPresenceForAgent(
                verifiedCaller,
                account_type,
                acct.account_id,
                [...catalogPropertyNames],
              );
            const accountPresence = presence.accounts.find(account => account.accountId === acct.account_id);
            const additionalProperties = Object.entries(accountPresence?.properties ?? {})
              .filter(([name, present]) => typeof present === 'boolean' && !catalogPropertyNames.has(name));
            if (additionalProperties.length > 0) {
              responseString += 'Additional credential presence:\n';
              for (const [name, present] of additionalProperties) {
                responseString += '- ' + name + ': ' + (present ? '[SET]' : '[NOT SET]') + '\n';
              }
            }
          } catch {
            // Supplemental authority is optional; preserve the existing catalog/status response.
          }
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
