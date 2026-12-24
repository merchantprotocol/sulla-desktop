// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { integrations } from '../../integrations/catalog';
import { getIntegrationService } from '../../services/IntegrationService';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { configuredVaultBrokerProvider, usesContainerVaultAuthority } from '../../../vault-broker';
import { BaseTool, ToolResponse } from '../base';
import type { ToolExecutionContext } from '../executionContext';
import { WebsiteAccountVisibility } from './WebsiteAccountVisibility';

import { getExtensionService } from '@pkg/agent/services/ExtensionService';

/**
 * Integration Get Credentials Tool - Worker class for execution
 * Returns credentials for ALL accounts of a given integration, or one exact account when
 * `account_id` is provided (including secret-free dynamic presence when backed by Vault).
 * The default account is marked with ★ DEFAULT.
 */
export class IntegrationGetCredentialsWorker extends BaseTool {
  private static readonly ACCOUNT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
  private static readonly BROKER_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/;
  private static readonly SYSTEM_METADATA_KEYS: readonly string[] = Object.freeze([
    'connection_status', 'connected_at', 'last_sync_at', 'account_label', 'llm_access',
  ]);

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

    if (account_id !== undefined &&
        (typeof account_id !== 'string' || !IntegrationGetCredentialsWorker.ACCOUNT_ID_PATTERN.test(account_id))) {
      return {
        successBoolean: false,
        responseString: 'The selected integration account is invalid.',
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

      // List all accounts for this integration this agent may know about, narrowing by exact account_id before visibility checks.
      const agentId = this.credentialAccess.agentIdFrom(this.state?.metadata, this.executionContext);
      const verifiedCaller = this.verifiedCallerFor(agentId);
      const metadataOptions = { strict: account_type === 'website', agentContext: this.executionContext };
      const candidateAccounts = await service.getAccounts(account_type, { ...metadataOptions, audience: 'agent' });
      const selectedAccounts = account_id === undefined
        ? candidateAccounts
        : candidateAccounts.filter(acct => acct.account_id === account_id);
      const accounts = await this.websiteAccounts.visibleAccounts(
        service, account_type, selectedAccounts, agentId, this.executionContext,
      );
      if (account_id !== undefined && accounts.length === 0) {
        return {
          successBoolean: false,
          responseString: `Account is not available for integration "${ account_type }".`,
        };
      }

      const catalogProperties = catalogEntry.properties ?? [];
      const catalogPropertyKeys = new Set(catalogProperties.map(prop => prop.key));
      const secretKeys = new Set(catalogProperties.filter(p => p.type === 'password').map(p => p.key));
      const excludedPresenceNames = new Set([
        ...catalogPropertyKeys,
        ...IntegrationGetCredentialsWorker.SYSTEM_METADATA_KEYS,
      ]);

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

        // Keep rendered values strictly scoped to catalog-declared keys; never emit raw dynamic fields.
        let storedLlmAccess: string | undefined;
        const storedValues: Record<string, string> = {};
        for (const fv of formValues) {
          if (fv.property === 'llm_access') storedLlmAccess = fv.value;
          if (catalogPropertyKeys.has(fv.property)) {
            storedValues[fv.property] = fv.value;
          }
        }

        // Check LLM access level for this account
        const llmAccess = this.credentialAccess.levelFor({ storedLevel: storedLlmAccess, agentId });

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
              // Full access returns the Vault value for catalog-declared fields only.
              displayValue = raw;
            }
          }
          responseString += `- ${ prop.title } (${ prop.key }): ${ displayValue } (${ prop.required ? 'Required' : 'Optional' })\n`;
        });

        if (account_id !== undefined && verifiedCaller && usesContainerVaultAuthority()) {
          responseString += await this.formatAdditionalCredentialPresence(
            verifiedCaller,
            account_type,
            acct.account_id,
            excludedPresenceNames,
          );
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

  private verifiedCallerFor(agentId: string): ToolExecutionContext | undefined {
    const context = this.executionContext;
    if (!context || typeof context.agent_id !== 'string') return undefined;
    const trimmedAgentId = context.agent_id.trim();
    if (!trimmedAgentId || !IntegrationGetCredentialsWorker.BROKER_IDENTIFIER_PATTERN.test(trimmedAgentId)) {
      return undefined;
    }
    if (trimmedAgentId !== agentId) return undefined;
    return trimmedAgentId === context.agent_id ? context : { ...context, agent_id: trimmedAgentId };
  }

  private async formatAdditionalCredentialPresence(
    verifiedCaller: ToolExecutionContext,
    integrationId: string,
    accountId: string,
    excludedPresenceNames: ReadonlySet<string>,
  ): Promise<string> {
    try {
      const broker = configuredVaultBrokerProvider.requireConfiguredCredentialBroker();
      if (typeof broker.integrationPresenceForAgent !== 'function') return '';
      const excludedForRequest = [...excludedPresenceNames]
        .filter(name => IntegrationGetCredentialsWorker.ACCOUNT_ID_PATTERN.test(name))
        .slice(0, 512);
      const presence = await broker.integrationPresenceForAgent(
        verifiedCaller,
        integrationId,
        accountId,
        excludedForRequest,
      );
      const accountPresence = Array.isArray(presence?.accounts)
        ? presence.accounts.find(account => account.accountId === accountId)
        : undefined;
      const additionalProperties = Object.entries(accountPresence?.properties ?? {})
        .filter(([name, present]) => typeof present === 'boolean' && !excludedPresenceNames.has(name));
      if (additionalProperties.length === 0) return '';

      let section = 'Additional credential presence:\n';
      for (const [name, present] of additionalProperties) {
        const sanitizedName = name.replace(/[\u0000-\u001f\u007f]/g, ' ');
        section += `- ${ sanitizedName }: ${ present ? '[SET]' : '[NOT SET]' }\n`;
      }
      return section;
    } catch {
      // Fail closed cleanly on 404/version-skew or broker error without crashing or leaking data.
      return '';
    }
  }
}
