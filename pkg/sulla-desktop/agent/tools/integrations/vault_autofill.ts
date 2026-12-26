// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { AgentTabWebContentsResolver } from '@pkg/main/browserTabs/AgentTabWebContentsResolver';
import { WebsiteLoginAutofillHandler } from '@pkg/main/startup/VaultTransferIpc';
import type { WebsiteLoginAutofillResult } from '@pkg/main/startup/VaultTransferIpc';

import { getIntegrationService } from '../../services/IntegrationService';
import type { IntegrationService } from '../../services/IntegrationService';
import { getVaultKeyService } from '../../services/VaultKeyService';
import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { HumanWebsiteLoginPolicy } from '../../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginPolicy.js';
import { AgentCredentialAccess } from '../../services/vaultAccessPolicy';
import { BaseTool, ToolResponse } from '../base';
import { VaultAutofillRefusalText } from './VaultAutofillRefusalText';

type WebsiteLoginService = Pick<IntegrationService, 'initialize' | 'getAccounts' | 'getIntegrationValue'>;
type AutofillHandlerFactory = (service: WebsiteLoginService, access: AgentCredentialAccess) => WebsiteLoginAutofillHandler;
type AutofillTabViewManager = Pick<BrowserTabViewManager, 'getWebContents'> & Partial<Pick<BrowserTabViewManager, 'wakeView'>>;

interface WebsiteLoginTarget {
  accountId: string;
  humanItem: boolean;
  fullAccess: boolean;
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
  reason?: 'missing_url' | 'origin_mismatch' | 'not_found' | 'policy_denied' | 'incomplete';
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
  private readonly tabViewManager: AutofillTabViewManager;
  private readonly tabResolver: AgentTabWebContentsResolver;

  constructor(
    serviceProvider: () => WebsiteLoginService = getIntegrationService,
    handlerFactory?: AutofillHandlerFactory,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly refusalText: VaultAutofillRefusalText = new VaultAutofillRefusalText(),
    tabViewManager: AutofillTabViewManager = BrowserTabViewManager.getInstance(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
    tabResolver: AgentTabWebContentsResolver = new AgentTabWebContentsResolver(tabViewManager),
  ) {
    super();
    this.serviceProvider = serviceProvider;
    this.websiteLoginMetadata = websiteLoginMetadata;
    this.tabViewManager = tabViewManager;
    this.tabResolver = tabResolver;
    this.handlerFactory = handlerFactory ?? ((service, access) => this.createHandler(service, access));
  }

  private createHandler(service: WebsiteLoginService, access: AgentCredentialAccess): WebsiteLoginAutofillHandler {
    return new WebsiteLoginAutofillHandler(
      () => service,
      this.tabViewManager,
      () => getVaultKeyService().isUnlocked(),
      access,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      this.tabResolver,
    );
  }

  protected parseInput(raw: unknown): Record<string, unknown> {
    const source = this.sourceInput(raw);
    const parsed = super.parseInput(source ?? raw);
    return source?.origin === null ? { ...parsed, origin: '' } : parsed;
  }

  private sourceInput(raw: unknown): Record<string, unknown> | null {
    let source: unknown = raw;
    if (typeof source === 'string') {
      try { source = JSON.parse(source) as unknown } catch { return null }
    }
    if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
    const record = source as Record<string, unknown>;
    const nested = record.input;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const nestedRecord = nested as Record<string, unknown>;
      if (record.assetId === undefined && typeof nestedRecord.assetId === 'string') return nestedRecord;
    }
    return record;
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const assetId = typeof input?.assetId === 'string' ? input.assetId.trim() : '';
    if (!assetId) return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', 'invalid_request');

    try {
      const service = this.serviceProvider();
      await service.initialize();

      const agentId = this.credentialAccess.agentIdFrom((this.state as any)?.metadata, this.executionContext);
      const resolvedTab = await this.tabResolver.resolve(assetId);
      if (!resolvedTab) {
        return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', 'tab_unavailable');
      }
      let { target, reason } = await this.findTarget(service, input, agentId, resolvedTab.webContents.getURL());
      const explicitAccountId = typeof input?.account_id === 'string'
        ? input.account_id.trim()
        : typeof input?.accountId === 'string' ? input.accountId.trim() : '';
      if (!target && explicitAccountId && reason !== 'origin_mismatch' && reason !== 'incomplete') {
        const humanItem = this.websiteLoginMetadata.isHumanItemAccountId(explicitAccountId);
        const tabUrl = resolvedTab.webContents.getURL();
        const suppliedSite = typeof input?.origin === 'string' && input.origin.trim() ? input.origin.trim() : undefined;
        const origin = this.websiteLoginMetadata.originFrom(suppliedSite ?? tabUrl);
        if (origin) {
          target = {
            accountId: explicitAccountId,
            humanItem,
            fullAccess: false,
            accountName: humanItem ? explicitAccountId : 'Website login',
            origin,
            displayNameCandidate: '',
          };
          reason = undefined;
        }
      }
      if (!target) return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', reason ?? 'not_found');

      const result = await this.handlerFactory(service, this.credentialAccess).handle({
        accountId:            target.accountId,
        humanItem:            target.humanItem,
        tabId:                assetId,
        agentId,
        executionContext: this.executionContext,
        origin:               target.origin,
        displayNameCandidate: target.displayNameCandidate,
      }, resolvedTab.webContents);

      const accountName = target.humanItem
        ? target.accountName
        : result.accountNameSafe ? target.accountName : 'Website login';
      const fillReason = result.reason ?? (result.allowed ? undefined : 'policy_denied');
      return this.response(result.filled, accountName, target.origin, fillReason, result);
    } catch {
      return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', 'unavailable');
    }
  }

  private async findTarget(service: WebsiteLoginService, input: any, agentId: string, tabUrl: string): Promise<WebsiteLoginTargetLookup> {
    const requestedAccountId = typeof input?.account_id === 'string'
      ? input.account_id.trim()
      : typeof input?.accountId === 'string' ? input.accountId.trim() : '';
    const hasSuppliedOrigin = Object.hasOwn(input ?? {}, 'origin') && input.origin !== undefined;
    const suppliedSite = hasSuppliedOrigin
      ? typeof input.origin === 'string' ? input.origin.trim() : ''
      : undefined;
    const tabOrigin = this.websiteLoginMetadata.originFrom(tabUrl);
    const suppliedOrigin = suppliedSite === undefined ? null : this.websiteLoginMetadata.originFrom(suppliedSite);
    if (suppliedSite !== undefined && (!suppliedOrigin || (tabOrigin && suppliedOrigin !== tabOrigin))) {
      return { target: null, reason: 'origin_mismatch' };
    }
    const requestedSite = suppliedSite ?? tabOrigin;

    const accounts = await service.getAccounts('website', { audience: 'agent', agentContext: this.executionContext });
    let missingUrl = false;
    let originMismatch = false;
    let notAllowed = false;
    let firstAllowedTarget: WebsiteLoginTarget | null = null;
    for (const account of accounts) {
      if (requestedAccountId && account.account_id !== requestedAccountId) continue;

      const humanLogin = account.humanItem === true;
      let humanPolicyValue: string | undefined;
      let humanFullAccess = false;
      if (humanLogin) {
        const policy = await service.getIntegrationValue('website', 'agent_policy', account.account_id, { strict: true, agentContext: this.executionContext });
        humanPolicyValue = policy?.value;
        const level = this.humanWebsiteLoginPolicy.levelForListing(humanPolicyValue, agentId);
        humanFullAccess = level === 'full';
        if (level !== 'autofill' && level !== 'full') {
          if (requestedAccountId) notAllowed = true;
          continue;
        }
      }
      // Apply caller policy before surfacing an incomplete credential result;
      // an unauthorized handle must remain indistinguishable from a missing one.
      if (humanLogin && !account.connected) {
        if (requestedAccountId) return { target: null, reason: 'incomplete' };
        continue;
      }
      const urlValue = await service.getIntegrationValue('website', 'website_url', account.account_id, { strict: true, agentContext: this.executionContext });
      let savedSites = [urlValue?.value].filter((value): value is string => Boolean(value));
      if (humanLogin) {
        const [websiteUrls, policy] = await Promise.all([
          service.getIntegrationValue('website', 'website_urls', account.account_id, { strict: true, agentContext: this.executionContext }),
          service.getIntegrationValue('website', 'agent_policy', account.account_id, { strict: true, agentContext: this.executionContext }),
        ]);
        const origins = this.websiteLoginMetadata.originsFromMetadata(websiteUrls?.value);
        if (websiteUrls) {
          const fullUrlOrigin = this.websiteLoginMetadata.originFrom(urlValue?.value);
          savedSites = humanFullAccess && urlValue?.value && fullUrlOrigin
            ? [urlValue.value, ...origins.filter(site => site !== fullUrlOrigin)]
            : origins;
        }
        humanPolicyValue = policy?.value;
      }
      const matches = (site: string, target: unknown) => humanLogin
        ? this.websiteLoginMetadata.matchesHumanLoginSite(site, target)
        : this.websiteLoginMetadata.matchesSite(site, target);
      const matchingSite = savedSites.find(site => !requestedSite || matches(site, requestedSite));
      if (!matchingSite) {
        if (!savedSites.length) {
          missingUrl = true;
          continue;
        }
        if (requestedSite) originMismatch = true;
        continue;
      }
      const origin = humanLogin && humanFullAccess
        ? matchingSite
        : this.websiteLoginMetadata.originFrom(requestedSite ?? matchingSite);
      if (!origin) {
        missingUrl = true;
        continue;
      }
      // Choosing for the agent: skip logins it may not autofill. A named account still
      // reaches the handler, which refuses it with policy_denied.
      if (humanLogin) {
        const policyHost = requestedSite ?? tabUrl;
        const level = this.humanWebsiteLoginPolicy.levelForFill(humanPolicyValue, agentId, policyHost);
        if (level !== 'autofill' && level !== 'full') {
          notAllowed = true;
          continue;
        }
      } else if (!requestedAccountId) {
        const access = await this.autofillAccess(service, account.account_id, agentId);
        if (!access.allowed) {
          notAllowed = true;
          continue;
        }
      }

      const candidate = typeof account.label === 'string' ? account.label : '';
      const target = {
        accountId:            account.account_id,
        humanItem:            humanLogin,
        fullAccess:           humanFullAccess,
        accountName:          humanLogin ? candidate : this.displayNameFrom(candidate.trim()),
        origin,
        displayNameCandidate: humanLogin ? humanFullAccess ? candidate : '' : candidate.trim(),
      };
      if (requestedAccountId) return { target };
      if (!firstAllowedTarget) firstAllowedTarget = target;
    }

    if (firstAllowedTarget) return { target: firstAllowedTarget };
    return { target: null, reason: notAllowed ? 'policy_denied' : originMismatch ? 'origin_mismatch' : missingUrl ? 'missing_url' : 'not_found' };
  }

  /** The item's AI-access level is the sole permission check for a website login. */
  private async autofillAccess(service: WebsiteLoginService, accountId: string, agentId: string): Promise<{ allowed: boolean }> {
    const access = await service.getIntegrationValue('website', 'llm_access', accountId, { strict: true, agentContext: this.executionContext });
    const level = this.credentialAccess.levelFor({ storedLevel: access?.value, agentId });
    return {
      allowed: level === 'autofill' || level === 'full',
    };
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
    details: Partial<WebsiteLoginAutofillResult> = {},
  ): VaultAutofillToolResponse {
    const fields = details.fields ?? { username: filled, password: filled };
    const result = {
      filled,
      accountName,
      origin,
      fields,
      authenticated: details.authenticated ?? false,
      outcome: details.outcome ?? 'unknown',
      outcome_reason: details.outcome_reason ?? 'none',
      visible_error: details.visible_error ?? '',
      ...(details.new_origin ? { new_origin: details.new_origin } : {}),
      ...(details.siteMatchFailureReason ? { siteMatchFailureReason: details.siteMatchFailureReason } : {}),
      ...(details.itemId ? { itemId: details.itemId } : {}),
    };
    const prefix = reason === 'policy_denied' ? 'not allowed; ' : '';
    const nextStep = filled
      ? ' Autofill submitted the login form. Call vault/login_outcome with this assetId to read the outcome and any visible page error. If the outcome is unknown, wait and check again.'
      : '';
    return {
      successBoolean: filled,
      responseString: `${ prefix }filled=${ filled }; fields=${ JSON.stringify(fields) }; authenticated=${ result.authenticated }; outcome=${ result.outcome }; outcome_reason=${ result.outcome_reason }; accountName=${ JSON.stringify(accountName) }; origin=${ origin }${ reason ? `; reason=${ reason }` : '' }${ result.visible_error ? `; visible_error=${ JSON.stringify(result.visible_error) }` : '' }${ nextStep }`,
      result: reason ? { ...result, reason } : result,
      // Callers (ToolExecutor, the relay tunnel) show error text first; the structured result is not readable there.
      ...(filled ? {} : { error: this.refusalText.messageFor(reason ?? 'fill_failed', origin) }),
    };
  }
}
