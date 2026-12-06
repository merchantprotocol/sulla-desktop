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

/**
 * Which website logins an agent may know about. Website logins carry an agent allow-list; an agent
 * outside it must not learn the login exists (no label, no id, no default marker). This is the same
 * check vault/list and vault/autofill use, shared by the account tools that list or pick logins.
 * Other integrations are returned unchanged.
 */
export class WebsiteAccountVisibility {
  constructor(
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  async visibleAccounts<T extends { account_id: string; humanItem?: boolean }>(
    service: WebsiteAccountService, accountType: string, accounts: T[], agentId: string, agentContext?: ToolExecutionContext,
  ): Promise<T[]> {
    if (accountType !== 'website') return accounts;
    const visible: T[] = [];
    for (const account of accounts) {
      const values = await this.accessValues(service, account.account_id, agentContext);
      if (account.humanItem === true) {
        if (this.humanPolicyAllowsListing(values.agent_policy, agentId)) visible.push(account);
        continue;
      }
      const agents = this.websiteLoginMetadata.agentAllowListFrom(values.agents);
      const level = this.credentialAccess.levelFor({ storedLevel: agents === null ? 'none' : values.llm_access, agentId, agents });
      if (level !== 'none') visible.push(account);
    }
    return visible;
  }

  /** Filter only human items when a caller already applies its legacy rule to agent-saved logins. */
  async visibleHumanWebsiteAccounts<T extends { account_id: string; humanItem?: boolean }>(
    service: WebsiteAccountService, accounts: T[], agentId: string, agentContext?: ToolExecutionContext,
  ): Promise<T[]> {
    const visible: T[] = [];
    for (const account of accounts) {
      if (account.humanItem !== true) continue;
      const values = await this.accessValues(service, account.account_id, agentContext);
      if (this.humanPolicyAllowsListing(values.agent_policy, agentId)) visible.push(account);
    }
    return visible;
  }

  isHumanWebsiteLogin(accountType: string, account: { humanItem?: boolean }): boolean {
    return accountType === 'website' && account.humanItem === true;
  }

  isStandaloneHumanWebsiteLogin(accountType: string, account: { account_id: string; humanItem?: boolean }): boolean {
    return this.isHumanWebsiteLogin(accountType, account) && this.websiteLoginMetadata.isHumanItemAccountId(account.account_id);
  }

  /** Only standalone human item handles are opaque; a linked ID can embed a username. */
  humanAccountId(account: { account_id: string }): string | undefined {
    return this.websiteLoginMetadata.isHumanItemAccountId(account.account_id) ? account.account_id : undefined;
  }

  async humanAccountSummary(service: WebsiteAccountService, account: { account_id: string }, agentContext?: ToolExecutionContext): Promise<string> {
    const { website_url } = await this.accessValues(service, account.account_id, agentContext);
    const origin = this.websiteLoginMetadata.originFrom(website_url);
    const id = this.humanAccountId(account);
    return `Saved login${ origin ? `: ${ origin }` : '' }${ id ? ` (account_id: "${ id }")` : '' }`;
  }

  /** Human logins are selected via autofill, never used as the agent-saved default. */
  async sharedWithEveryAgent(service: WebsiteAccountService, accountId: string, humanItem = false, agentContext?: ToolExecutionContext): Promise<boolean> {
    if (humanItem) return false;
    const agents = this.websiteLoginMetadata.agentAllowListFrom((await this.accessValues(service, accountId, agentContext)).agents);
    return agents === undefined || (Array.isArray(agents) && agents.length === 0);
  }

  /** Strict: only strict website reads carry the agents allow-list; a read failure throws (fails closed). */
  private async accessValues(service: WebsiteAccountService, accountId: string, agentContext?: ToolExecutionContext): Promise<Record<string, string>> {
    const values: Record<string, string> = {};
    for (const value of await service.getFormValues('website', accountId, { strict: true, agentContext })) values[value.property] = value.value;
    return values;
  }

  private humanPolicyAllowsListing(policy: unknown, agentId: string): boolean {
    const level = this.humanWebsiteLoginPolicy.levelForListing(policy, agentId);
    return level === 'autofill' || level === 'full';
  }
}
