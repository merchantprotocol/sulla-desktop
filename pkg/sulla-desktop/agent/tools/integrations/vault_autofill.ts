// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { WebsiteLoginAutofillHandler } from '@pkg/main/startup/VaultTransferIpc';
import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { TabAccessPolicy } from '@pkg/main/browserTabs/TabAccessPolicy';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

import { getIntegrationService } from '../../services/IntegrationService';
import type { IntegrationService } from '../../services/IntegrationService';
import { getVaultKeyService } from '../../services/VaultKeyService';
import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';
import { VaultAutofillRefusalText } from './VaultAutofillRefusalText';

type WebsiteLoginService = Pick<IntegrationService, 'initialize' | 'getAccounts' | 'getIntegrationValue'>;
type AutofillHandlerFactory = (service: WebsiteLoginService, access: AgentCredentialAccess) => WebsiteLoginAutofillHandler;

interface WebsiteLoginTarget {
  accountId: string;
  accountName: string;
  origin: string;
  displayNameCandidate: string;
}

/** BaseTool spreads extra response fields into the ToolResult, so a refusal's readable text rides as `error`. */
interface VaultAutofillToolResponse extends ToolResponse {
  error?: string;
}

interface WebsiteLoginTargetLookup {
  target: WebsiteLoginTarget | null;
  reason?: 'missing_url' | 'origin_mismatch' | 'not_found' | 'policy_denied';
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
  private readonly websiteLoginMetadata: WebsiteLoginMetadata;

  constructor(
    serviceProvider: () => WebsiteLoginService = getIntegrationService,
    handlerFactory?: AutofillHandlerFactory,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly refusalText: VaultAutofillRefusalText = new VaultAutofillRefusalText(),
  ) {
    super();
    this.serviceProvider = serviceProvider;
    this.websiteLoginMetadata = websiteLoginMetadata;
    this.handlerFactory = handlerFactory ?? ((service, access) => new WebsiteLoginAutofillHandler(
      () => service,
      BrowserTabViewManager.getInstance(),
      () => getVaultKeyService().isUnlocked(),
      access,
    ));
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const assetId = typeof input?.assetId === 'string' ? input.assetId.trim() : '';
    if (!assetId) return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', 'invalid_request');

    try {
      tabRegistry.assertCanAccess(assetId, TabCaller.fromToolState(this.state));
    } catch {
      return { successBoolean: false, responseString: TabAccessPolicy.refusalMessage, error: TabAccessPolicy.refusalMessage };
    }

    try {
      const service = this.serviceProvider();
      await service.initialize();

      const agentId = this.credentialAccess.agentIdFrom((this.state as any)?.metadata, this.executionContext);
      const { target, reason } = await this.findTarget(service, input, agentId);
      if (!target) return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', reason ?? 'not_found');

      const result = await this.handlerFactory(service, this.credentialAccess).handle({
        accountId:            target.accountId,
        tabId:                assetId,
        agentId,
        origin:               target.origin,
        displayNameCandidate: target.displayNameCandidate,
      });

      const accountName = result.accountNameSafe ? target.accountName : 'Website login';
      const fillReason = result.reason ?? (result.allowed ? undefined : 'policy_denied');
      return this.response(result.filled, accountName, target.origin, fillReason);
    } catch {
      return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', 'unavailable');
    }
  }

  private async findTarget(service: WebsiteLoginService, input: any, agentId: string): Promise<WebsiteLoginTargetLookup> {
    const requestedAccountId = typeof input?.account_id === 'string'
      ? input.account_id.trim()
      : typeof input?.accountId === 'string' ? input.accountId.trim() : '';
    const requestedSite = typeof input?.origin === 'string' && input.origin.trim()
      ? input.origin.trim()
      : undefined;
    if (requestedSite && !this.websiteLoginMetadata.originFrom(requestedSite)) return { target: null, reason: 'origin_mismatch' };

    const accounts = await service.getAccounts('website', { strict: true });
    let missingUrl = false;
    let originMismatch = false;
    let notAllowed = false;
    for (const account of accounts) {
      if (requestedAccountId && account.account_id !== requestedAccountId) continue;

      const urlValue = await service.getIntegrationValue('website', 'website_url', account.account_id, { strict: true });
      const savedSite = urlValue?.value;
      const origin = this.websiteLoginMetadata.originFrom(savedSite);
      if (!origin) {
        missingUrl = true;
        continue;
      }
      if (requestedSite && !this.websiteLoginMetadata.matchesSite(savedSite, requestedSite)) {
        originMismatch = true;
        continue;
      }
      // Choosing for the agent: skip logins it may not autofill. A named account still
      // reaches the handler, which refuses it with policy_denied.
      if (!requestedAccountId && !await this.mayAutofill(service, account.account_id, agentId)) {
        notAllowed = true;
        continue;
      }

      const candidate = typeof account.label === 'string' ? account.label.trim() : '';
      return {
        target: {
          accountId:            account.account_id,
          accountName:          this.displayNameFrom(candidate),
          origin,
          displayNameCandidate: candidate,
        },
      };
    }

    return { target: null, reason: notAllowed ? 'policy_denied' : originMismatch ? 'origin_mismatch' : missingUrl ? 'missing_url' : 'not_found' };
  }

  /** Same metadata rule the fill handler enforces; a read failure propagates and fails closed. */
  private async mayAutofill(service: WebsiteLoginService, accountId: string, agentId: string): Promise<boolean> {
    const access = await service.getIntegrationValue('website', 'llm_access', accountId, { strict: true });
    const agentsValue = await service.getIntegrationValue('website', 'agents', accountId, { strict: true });
    const agents = this.websiteLoginMetadata.agentAllowListFrom(agentsValue?.value);
    const level = this.credentialAccess.levelFor({
      storedLevel: agents === null ? 'none' : access?.value,
      agentId,
      agents:      agents === null ? undefined : agents,
    });
    return level === 'autofill' || level === 'full';
  }

  private displayNameFrom(candidate: string): string {
    const safe = candidate.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    return safe && !safe.includes('@') ? safe : 'Website login';
  }

  private response(
    filled: boolean,
    accountName: string,
    origin: string,
    reason?: string,
  ): VaultAutofillToolResponse {
    const result = { filled, accountName, origin };
    const prefix = reason === 'policy_denied' ? 'not allowed; ' : '';
    return {
      successBoolean: filled,
      responseString: `${ prefix }filled=${ filled }; accountName=${ JSON.stringify(accountName) }; origin=${ origin }${ reason ? `; reason=${ reason }` : '' }`,
      result: reason ? { ...result, reason } : result,
      // Callers (ToolExecutor, the relay tunnel) show error text first; the structured result is not readable there.
      ...(filled ? {} : { error: this.refusalText.messageFor(reason ?? 'fill_failed', origin) }),
    };
  }
}
