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
    const { account_type, account_id } = input;
    const hasExactAccount = account_id !== undefined;

    if (hasExactAccount && (typeof account_id !== 'string' || account_id.length === 0)) {
      return {
        successBoolean: false,
        responseString: 'Invalid account_id. Provide one exact account identifier.',
      };
    }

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
      const metadataOptions = { strict: account_type === 'website', agentContext: this.executionContext };
      const candidateAccounts = await service.getAccounts(account_type, { ...metadataOptions, audience: 'agent' });
      const selectedAccounts = hasExactAccount
        ? candidateAccounts.filter(acct => acct.account_id === account_id)
        : candidateAccounts;
      const accounts = await this.websiteAccounts.visibleAccounts(service, account_type,
        selectedAccounts, agentId, this.executionContext);
      // Resolve the caller's existing account visibility policy before the exact-account metadata read.
      // A scoped read is not an authorization check, and an explicit selection must not return other accounts.
      if (hasExactAccount && accounts.length === 0) {
        return {
          successBoolean: false,
          responseString: `Account is not available for integration "${ account_type }".`,
        };
      }

      const catalogProperties = catalogEntry.properties ?? [];
      const catalogPropertyKeys = new Set(catalogProperties.map(prop => prop.key));
      const secretKeys = new Set(catalogProperties.filter(prop => prop.type === 'password').map(prop => prop.key));
      const systemMetadataKeys = new Set(['connection_status', 'connected_at', 'last_sync_at', 'account_label', 'llm_access']);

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
        // Preserve the established agent-facing access path. A settings/metadata
        // read alone does not prove that this account is authorized for the caller.
        const accessFormValues = await service.getFormValues(account_type, acct.account_id, metadataOptions);
        const llmAccess = this.credentialAccess.levelFor({
          storedLevel: accessFormValues.find(value => value.property === 'llm_access')?.value,
          agentId,
        });

        // None accounts expose no account metadata or credential fields.
        if (llmAccess === 'none') {
          const defaultMarker = acct.active ? ' ★ DEFAULT' : '';
          responseString += `--- Account: ${ acct.label } (${ acct.account_id })${ defaultMarker } ---\n`;
          responseString += `[VAULT PROTECTED] — AI access is set to "none" for this account.\n\n`;
          continue;
        }

        // This read is scoped to the already-authorized account. It supplies access metadata and
        // field-presence metadata only; values are never emitted for dynamic fields.
        const metadataValues = await service.getMetadataValues(account_type, acct.account_id, metadataOptions);
        const metadataStoredValues = new Map<string, string>();
        for (const value of metadataValues) {
          metadataStoredValues.set(value.property, value.value);
        }

        const status = await service.getConnectionStatus(account_type, acct.account_id, metadataOptions);
        const canReadDeclaredValues = (llmAccess === 'full' || llmAccess === 'autofill') && catalogProperties.length > 0;
        const formValues = canReadDeclaredValues
          ? accessFormValues
          : [];

        // Keep Full/Autofill egress scoped to catalog-declared fields, never dynamic fields.
        const storedValues = new Map<string, string>();
        for (const fv of formValues) {
          if (catalogPropertyKeys.has(fv.property)) {
            storedValues.set(fv.property, fv.value);
          }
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

          const storedValue = llmAccess === 'metadata'
            ? metadataStoredValues.get(prop.key)
            : storedValues.get(prop.key);
          const hasValue = storedValue !== undefined;
          let displayValue = '[NOT SET]';
          if (hasValue || (secretKeys.has(prop.key) && llmAccess !== 'full' && status.connected)) {
            const raw = String(storedValue);

            // Apply LLM access restrictions without reading form values for Metadata callers.
            if (llmAccess === 'metadata') {
              displayValue = secretKeys.has(prop.key) ? '[VAULT PROTECTED]' : raw;
            } else if (llmAccess === 'autofill') {
              displayValue = secretKeys.has(prop.key)
                ? '[VAULT PROTECTED — use vault/autofill tool to fill this]'
                : raw;
            } else {
              // Full access returns the Vault value for catalog-declared fields only.
              displayValue = raw;
            }
          }
          responseString += `- ${ prop.title } (${ prop.key }): ${ displayValue } (${ prop.required ? 'Required' : 'Optional' })\n`;
        });

        if (llmAccess === 'metadata' || llmAccess === 'full') {
          const dynamicFields = metadataValues.filter(value =>
            !catalogPropertyKeys.has(value.property) && !systemMetadataKeys.has(value.property));
          if (dynamicFields.length > 0) {
            responseString += `Dynamic fields:\n`;
            for (const value of dynamicFields) {
              const fieldName = value.property.replace(/[\u0000-\u001f\u007f]/g, ' ');
              const hasStoredValue = typeof value.value === 'string' && value.value.length > 0;
              responseString += `- ${ fieldName }: ${ hasStoredValue ? '[SET]' : '[NOT SET]' }\n`;
            }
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
