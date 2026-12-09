// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getIntegrationService } from '../../services/IntegrationService';
import type { IntegrationService } from '../../services/IntegrationService';
import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { HumanWebsiteLoginPolicy } from '../../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginPolicy.js';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';
import { WebsiteAccountVisibility } from './WebsiteAccountVisibility';

type VaultListIntegrationService = Pick<IntegrationService, 'initialize' | 'getAccounts' | 'getFormValues'>;

/**
 * Vault List Tool — lists website logins the caller may know about by name and origin.
 * Full-access human Logins keep their saved title and URL; the safe account ID is included as the autofill handle.
 */
export class VaultListWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly serviceProvider: () => VaultListIntegrationService = getIntegrationService,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
    private readonly websiteAccounts: WebsiteAccountVisibility = new WebsiteAccountVisibility(credentialAccess, websiteLoginMetadata),
  ) {
    super();
  }

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    try {
      const service = this.serviceProvider();
      await service.initialize();

      const accounts = await service.getAccounts('website', { audience: 'agent', agentContext: this.executionContext });
      const agentId = this.credentialAccess.agentIdFrom((this.state as any)?.metadata, this.executionContext);
      const visibleAccounts: Array<{ accountId: string | undefined; name: string; origin: string }> = [];

      for (const acct of accounts) {
        const formValues = await service.getFormValues('website', acct.account_id, { agentContext: this.executionContext });
        const storedValues: Record<string, string> = {};
        for (const fv of formValues) {
          storedValues[fv.property] = fv.value;
        }

        const websiteUrl = storedValues['website_url'];
        const origin = this.websiteLoginMetadata.originFrom(websiteUrl);
        if (!origin) continue;
        const humanOrigins = acct.humanItem === true
          ? this.websiteLoginMetadata.originsFromMetadata(storedValues['website_urls'])
          : [];

        const humanAccessLevel = acct.humanItem === true
          ? this.humanWebsiteLoginPolicy.levelForListing(storedValues['agent_policy'], agentId)
          : undefined;
        const llmAccess = acct.humanItem === true
          ? humanAccessLevel!
          : this.credentialAccess.levelFor({
            storedLevel: storedValues['llm_access'],
            agentId,
          });

        if (llmAccess !== 'autofill' && llmAccess !== 'full') {
          continue;
        }

        const origins = humanOrigins.length ? humanOrigins : [origin];
        for (const listedOrigin of origins) {
          visibleAccounts.push({
            accountId: this.safeAccountIdFrom(acct),
            name: acct.humanItem === true
              ? acct.label
              : this.accountNameFrom(acct.label, acct.account_id, storedValues['username']),
            origin: acct.humanItem === true && humanAccessLevel === 'full' && listedOrigin === origins[0] ? websiteUrl! : listedOrigin,
          });
        }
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

  /** Human linked IDs are private, even if they happen to look like a UUID. */
  private safeAccountIdFrom(account: { account_id: string; humanItem?: boolean }): string | undefined {
    if (account.humanItem === true) return this.websiteAccounts.humanAccountId(account);
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(account.account_id)
      ? account.account_id
      : undefined;
  }
}
