// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { WebsiteLoginAutofillHandler } from '@pkg/main/startup/VaultTransferIpc';

import { getIntegrationService } from '../../services/IntegrationService';
import type { IntegrationService } from '../../services/IntegrationService';
import { getVaultKeyService } from '../../services/VaultKeyService';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';

type WebsiteLoginService = Pick<IntegrationService, 'initialize' | 'getAccounts' | 'getIntegrationValue'>;
type AutofillHandlerFactory = (service: WebsiteLoginService, access: AgentCredentialAccess) => WebsiteLoginAutofillHandler;

interface WebsiteLoginTarget {
  accountId: string;
  accountName: string;
  origin: string;
  displayNameCandidate: string;
}

/**
 * Vault Autofill Tool. It selects a website login from metadata, then calls
 * the same main-process handler registered for vault:autofill. The vault
 * encrypts the credential for the target renderer; this tool sees only safe metadata.
 */
export class VaultAutofillWorker extends BaseTool {
  name = '';
  description = '';

  private readonly serviceProvider: () => WebsiteLoginService;
  private readonly handlerFactory: AutofillHandlerFactory;

  constructor(
    serviceProvider: () => WebsiteLoginService = getIntegrationService,
    handlerFactory?: AutofillHandlerFactory,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
  ) {
    super();
    this.serviceProvider = serviceProvider;
    this.handlerFactory = handlerFactory ?? ((service, access) => new WebsiteLoginAutofillHandler(
      () => service,
      BrowserTabViewManager.getInstance(),
      () => getVaultKeyService().isUnlocked(),
      access,
    ));
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const assetId = typeof input?.assetId === 'string' ? input.assetId.trim() : '';
    if (!assetId) return this.response(false, 'Website login', this.originFrom(input?.origin) ?? 'unknown');

    try {
      const service = this.serviceProvider();
      await service.initialize();

      const target = await this.findTarget(service, input);
      if (!target) return this.response(false, 'Website login', this.originFrom(input?.origin) ?? 'unknown');

      const agentId = this.credentialAccess.agentIdFrom((this.state as any)?.metadata);
      const result = await this.handlerFactory(service, this.credentialAccess).handle({
        accountId:            target.accountId,
        tabId:                assetId,
        agentId,
        origin:               target.origin,
        displayNameCandidate: target.displayNameCandidate,
      });

      const accountName = result.accountNameSafe ? target.accountName : 'Website login';
      return this.response(result.filled, accountName, target.origin, !result.allowed);
    } catch {
      return this.response(false, 'Website login', this.originFrom(input?.origin) ?? 'unknown');
    }
  }

  private async findTarget(service: WebsiteLoginService, input: any): Promise<WebsiteLoginTarget | null> {
    const requestedAccountId = typeof input?.account_id === 'string'
      ? input.account_id.trim()
      : typeof input?.accountId === 'string' ? input.accountId.trim() : '';
    const requestedOrigin = typeof input?.origin === 'string' && input.origin.trim()
      ? this.originFrom(input.origin)
      : undefined;
    if (typeof input?.origin === 'string' && input.origin.trim() && !requestedOrigin) return null;

    const accounts = await service.getAccounts('website', { strict: true });
    for (const account of accounts) {
      if (requestedAccountId && account.account_id !== requestedAccountId) continue;

      const urlValue = await service.getIntegrationValue('website', 'website_url', account.account_id, { strict: true });
      const origin = this.originFrom(urlValue?.value);
      if (!origin || (requestedOrigin && origin !== requestedOrigin)) continue;

      const candidate = typeof account.label === 'string' ? account.label.trim() : '';
      return {
        accountId:            account.account_id,
        accountName:          this.displayNameFrom(candidate),
        origin,
        displayNameCandidate: candidate,
      };
    }

    return null;
  }

  /** Return only a canonical HTTP(S) origin; paths and URL userinfo never leave the main process. */
  private originFrom(value: unknown): string | null {
    if (typeof value !== 'string' || !value) return null;
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
    } catch {
      return null;
    }
  }

  private displayNameFrom(candidate: string): string {
    const safe = candidate.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    return safe && !safe.includes('@') ? safe : 'Website login';
  }

  private response(filled: boolean, accountName: string, origin: string, notAllowed = false): ToolResponse {
    const result = { filled, accountName, origin };
    const prefix = notAllowed ? 'not allowed; ' : '';
    return {
      successBoolean: filled,
      responseString: `${ prefix }filled=${ filled }; accountName=${ JSON.stringify(accountName) }; origin=${ origin }`,
      result,
    };
  }
}
