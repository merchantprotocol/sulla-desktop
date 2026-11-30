// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getIntegrationService } from '../../services/IntegrationService';
import type { IntegrationService } from '../../services/IntegrationService';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';

type VaultListIntegrationService = Pick<IntegrationService, 'initialize' | 'getAccounts' | 'getFormValues'>;

/**
 * Vault List Tool — lists website logins the caller may know about by name and origin.
 * Credential values and identifying account IDs are NEVER returned.
 */
export class VaultListWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly serviceProvider: () => VaultListIntegrationService = getIntegrationService,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
  ) {
    super();
  }

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    try {
      const service = this.serviceProvider();
      await service.initialize();

      const accounts = await service.getAccounts('website', { strict: true });
      const agentId = this.credentialAccess.agentIdFrom((this.state as any)?.metadata);
      const visibleAccounts: Array<{ name: string; origin: string }> = [];

      for (const acct of accounts) {
        const formValues = await service.getFormValues('website', acct.account_id, { strict: true });
        const storedValues: Record<string, string> = {};
        for (const fv of formValues) {
          storedValues[fv.property] = fv.value;
        }

        const agents = this.agentAllowListFrom(storedValues['agents']);
        const origin = this.originFrom(storedValues['website_url']);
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

      const lines = visibleAccounts.map(({ name, origin }) => `- ${ name }: ${ origin }`);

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

  /** A missing allow-list keeps legacy accounts available; malformed lists fail closed. */
  private agentAllowListFrom(value: string | undefined): readonly string[] | null | undefined {
    if (value === undefined || value.trim() === '') return undefined;

    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) && parsed.every(agentId => typeof agentId === 'string')
        ? parsed
        : null;
    } catch {
      return null;
    }
  }

  /** Expose only a web origin, never URL userinfo, path, query, or fragment. */
  private originFrom(value: string | undefined): string | null {
    if (!value) return null;

    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
    } catch {
      return null;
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
}
