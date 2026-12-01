// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getIntegrationService } from '../../services/IntegrationService';
import type { IntegrationService } from '../../services/IntegrationService';
import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';

type VaultListIntegrationService = Pick<IntegrationService, 'initialize' | 'getAccounts' | 'getFormValues'>;

/**
 * Vault List Tool — lists website logins the caller may know about by name and origin.
 * Credential values are never returned. The safe account ID is included as the autofill handle.
 */
export class VaultListWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly serviceProvider: () => VaultListIntegrationService = getIntegrationService,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
  ) {
    super();
  }

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    try {
      const service = this.serviceProvider();
      await service.initialize();

      const accounts = await service.getAccounts('website', { strict: true });
      const agentId = this.credentialAccess.agentIdFrom((this.state as any)?.metadata, this.executionContext);
      const visibleAccounts: Array<{ accountId: string | undefined; name: string; origin: string }> = [];

      for (const acct of accounts) {
        const formValues = await service.getFormValues('website', acct.account_id, { strict: true });
        const storedValues: Record<string, string> = {};
        for (const fv of formValues) {
          storedValues[fv.property] = fv.value;
        }

        const agents = this.websiteLoginMetadata.agentAllowListFrom(storedValues['agents']);
        const websiteUrl = storedValues['website_url'];
        const origin = this.websiteLoginMetadata.originFrom(websiteUrl);
        if (!origin) continue;

        const llmAccess = this.credentialAccess.levelFor({
          storedLevel: agents === null ? 'none' : storedValues['llm_access'],
          agentId,
          agents,
        });

        if (llmAccess !== 'autofill' && llmAccess !== 'full') {
          continue;
        }

        visibleAccounts.push({
          accountId: this.safeAccountIdFrom(acct.account_id),
          name: this.accountNameFrom(acct.label, acct.account_id, storedValues['username']),
          origin,
        });
      }

      if (visibleAccounts.length === 0) {
        return {
          successBoolean: true,
          responseString: 'No saved website credentials found in the vault.',
        };
      }

      const lines = visibleAccounts.map(({ accountId, name, origin }) =>
        `- ${ name }: ${ origin }${ accountId ? ` (account_id: ${ accountId })` : '' }`);

      return {
        successBoolean: true,
        responseString: `Saved website credentials:\n\n${ lines.join('\n') }`,
      };
    } catch {
      return {
        successBoolean: false,
        responseString: 'Unable to list website credentials.',
      };
    }
  }

  /** Account metadata can fall back to an ID; never echo an ID or username as the name. */
  private accountNameFrom(label: string, accountId: string, username: string | undefined): string {
    const name = label.trim();
    const normalizedName = name.toLowerCase();
    const normalizedAccountId = accountId.toLowerCase();
    const normalizedUsername = username?.trim().toLowerCase();

    if (!name || normalizedName === normalizedAccountId || (normalizedUsername && normalizedName.includes(normalizedUsername))) {
      return 'Website login';
    }

    return name;
  }

  /** Only UUID handles are safe to echo; legacy IDs may contain usernames or email addresses. */
  private safeAccountIdFrom(accountId: string): string | undefined {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(accountId)
      ? accountId
      : undefined;
  }
}
