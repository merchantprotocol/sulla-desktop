// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';

import type { IntegrationService } from '../../services/IntegrationService';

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
  ) {}

  async visibleAccounts<T extends { account_id: string }>(
    service: WebsiteAccountService, accountType: string, accounts: T[], agentId: string,
  ): Promise<T[]> {
    if (accountType !== 'website') return accounts;
    const visible: T[] = [];
    for (const account of accounts) {
      const values = await this.accessValues(service, account.account_id);
      const agents = this.websiteLoginMetadata.agentAllowListFrom(values.agents);
      const level = this.credentialAccess.levelFor({ storedLevel: agents === null ? 'none' : values.llm_access, agentId, agents });
      if (level !== 'none') visible.push(account);
    }
    return visible;
  }

  /** A login every agent may use (no allow-list, or an empty one): the only kind an agent may make the default. */
  async sharedWithEveryAgent(service: WebsiteAccountService, accountId: string): Promise<boolean> {
    const agents = this.websiteLoginMetadata.agentAllowListFrom((await this.accessValues(service, accountId)).agents);
    return agents === undefined || (Array.isArray(agents) && agents.length === 0);
  }

  /** Strict: only strict website reads carry the agents allow-list; a read failure throws (fails closed). */
  private async accessValues(service: WebsiteAccountService, accountId: string): Promise<Record<string, string>> {
    const values: Record<string, string> = {};
    for (const value of await service.getFormValues('website', accountId, { strict: true })) values[value.property] = value.value;
    return values;
  }
}
