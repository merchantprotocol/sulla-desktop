// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { HumanWebsiteLoginPolicy } from '../../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginPolicy.js';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';

import type { IntegrationService } from '../../services/IntegrationService';
import type { ToolExecutionContext } from '../executionContext';

type WebsiteAccountService = Pick<IntegrationService, 'getFormValues'>;

/** Keeps website login handles intact; the Vault item AI-access level is evaluated by the Vault. */
export class WebsiteAccountVisibility {
  constructor(
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  /** Website accounts appear only at the level granted by their own Vault item policy. */
  async visibleAccounts<T extends { account_id: string; humanItem?: boolean }>(
    service: WebsiteAccountService, accountType: string, accounts: T[], agentId: string, _agentContext?: ToolExecutionContext,
  ): Promise<T[]> {
    if (accountType !== 'website') return accounts;
    const visible: T[] = [];
    for (const account of accounts) {
      const values: Record<string, string> = {};
      for (const value of await service.getFormValues('website', account.account_id)) values[value.property] = value.value;
      if (account.humanItem === true) {
        const level = this.humanWebsiteLoginPolicy.levelForListing(values['agent_policy'], agentId);
        if (level === 'autofill' || level === 'full') visible.push(account);
        continue;
      }

      const level = this.credentialAccess.levelFor({
        storedLevel: values['llm_access'],
        agentId,
      });
      if (level !== 'none') visible.push(account);
    }
    return visible;
  }

  async sharedWithEveryAgent(service: WebsiteAccountService, accountId: string, agentContext?: ToolExecutionContext): Promise<boolean> {
    const values: Record<string, string> = {};
    for (const value of await service.getFormValues('website', accountId, { agentContext })) values[value.property] = value.value;
    const agents = this.websiteLoginMetadata.agentAllowListFrom(values['agents']);
    return agents === undefined || (Array.isArray(agents) && agents.length === 0);
  }

  isHumanWebsiteLogin(accountType: string, account: { humanItem?: boolean }): boolean {
    return accountType === 'website' && account.humanItem === true;
  }

  humanAccountId(account: { account_id: string }): string | undefined {
    return this.websiteLoginMetadata.isHumanItemAccountId(account.account_id) ? account.account_id : undefined;
  }

  async humanAccountSummary(
    service: WebsiteAccountService, account: { account_id: string }, agentContext?: ToolExecutionContext,
  ): Promise<string> {
    const values = await service.getFormValues('website', account.account_id, { agentContext });
    const websiteUrl = values.find(value => value.property === 'website_url')?.value;
    const origin = this.websiteLoginMetadata.originFrom(websiteUrl);
    const value = (property: string) => values.find(entry => entry.property === property)?.value;
    const fullAccess = this.humanWebsiteLoginPolicy.levelForListing(value('agent_policy'), '') === 'full';
    const name = fullAccess ? value('account_label') : undefined;
    const site = fullAccess ? websiteUrl : origin;
    const id = this.humanAccountId(account);
    return `${ name ?? 'Saved login' }${ site ? `: ${ site }` : '' }${ id ? ` (account_id: "${ id }")` : '' }`;
  }

}
