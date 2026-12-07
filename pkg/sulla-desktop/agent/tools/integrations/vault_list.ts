// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getIntegrationService } from '../../services/IntegrationService';
import type { IntegrationService } from '../../services/IntegrationService';
import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';
import { WebsiteAccountVisibility } from './WebsiteAccountVisibility';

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
      const visibleHumanAccounts = await this.websiteAccounts.visibleHumanWebsiteAccounts(service, accounts, agentId, this.executionContext);
      const visibleHumanAccountIds = new Set(visibleHumanAccounts.map(account => account.account_id));
      const eligibleAccounts = accounts.filter(account =>
        !this.websiteAccounts.isHumanWebsiteLogin('website', account) || visibleHumanAccountIds.has(account.account_id));
      const visibleAccounts: Array<{ accountId: string | undefined; name: string; origin: string; siteIssue?: string }> = [];

      for (const acct of eligibleAccounts) {
        const formValues = await service.getFormValues('website', acct.account_id, { strict: true, agentContext: this.executionContext });
        const storedValues: Record<string, string> = {};
        for (const fv of formValues) {
          storedValues[fv.property] = fv.value;
        }

        const agents = this.websiteLoginMetadata.agentAllowListFrom(storedValues['agents']);

        const llmAccess = this.credentialAccess.levelFor({
          storedLevel: agents === null ? 'none' : storedValues['llm_access'],
          agentId,
          agents,
        });

        if (llmAccess !== 'autofill' && llmAccess !== 'full') {
          continue;
        }

        const origins = this.websiteLoginMetadata.originsFromMetadata(
          acct.humanItem === true && storedValues.website_urls !== undefined
            ? storedValues.website_urls
            : [storedValues.website_url],
        );
        const accountId = this.safeAccountIdFrom(acct);
        const name = acct.humanItem === true ? 'Saved login' : this.accountNameFrom(acct.label, acct.account_id, storedValues.username);
        for (const origin of origins) {
          visibleAccounts.push({ accountId, name, origin, siteIssue: this.websiteLoginMetadata.savedSiteIssue(origin) ?? undefined });
        }
      }

      if (visibleAccounts.length === 0) {
        return {
          successBoolean: true,
          responseString: 'No saved website credentials found in the vault.',
        };
      }

      const lines = visibleAccounts.map(({ accountId, name, origin, siteIssue }) =>
        `- ${ name }: ${ origin }${ accountId ? ` (account_id: ${ accountId })` : '' }${ siteIssue ? ` (refused: ${ siteIssue })` : '' }`);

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
