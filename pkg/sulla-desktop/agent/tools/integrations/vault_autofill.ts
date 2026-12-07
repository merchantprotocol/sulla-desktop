// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WebsiteLoginVisibleError } from '@pkg/main/startup/WebsiteLoginVisibleError';
import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { WebsiteLoginAutofillHandler } from '@pkg/main/startup/VaultTransferIpc';
import type { WebsiteLoginAutofillResult } from '@pkg/main/startup/VaultTransferIpc';
import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { TabAccessPolicy } from '@pkg/main/browserTabs/TabAccessPolicy';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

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
type AutofillTabViewManager = Pick<BrowserTabViewManager, 'getWebContents'>;

interface WebsiteLoginTarget {
  accountId: string;
  humanItem: boolean;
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
  reason?: 'missing_url' | 'origin_mismatch' | 'not_found' | 'policy_denied' | 'incomplete' | 'tab_unavailable';
  siteMatchFailureReason?: string;
  itemId?: string;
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

  constructor(
    serviceProvider: () => WebsiteLoginService = getIntegrationService,
    handlerFactory?: AutofillHandlerFactory,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly refusalText: VaultAutofillRefusalText = new VaultAutofillRefusalText(),
    tabViewManager: AutofillTabViewManager = BrowserTabViewManager.getInstance(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {
    super();
    this.serviceProvider = serviceProvider;
    this.websiteLoginMetadata = websiteLoginMetadata;
    this.tabViewManager = tabViewManager;
    this.handlerFactory = handlerFactory ?? ((service, access) => new WebsiteLoginAutofillHandler(
      () => service,
      BrowserTabViewManager.getInstance(),
      () => getVaultKeyService().isUnlocked(),
      access,
    ));
  }

  /** R4-02: an explicit `origin: null` is a (failed) destination pin, not an omitted field. */
  protected override parseInput(raw: unknown): Record<string, unknown> {
    const parsed = super.parseInput(raw);
    let source: unknown = raw;
    if (typeof source === 'string') {
      try { source = JSON.parse(source); } catch { return parsed; }
    }
    const record = source && typeof source === 'object' && !Array.isArray(source) ? source as Record<string, unknown> : null;
    const nested = record?.input && typeof record.input === 'object' && !Array.isArray(record.input) ? record.input as Record<string, unknown> : null;
    const explicitNull = (value: Record<string, unknown> | null) => value !== null && Object.hasOwn(value, 'origin') && value.origin === null;
    if (explicitNull(record) || (!record?.origin && explicitNull(nested))) parsed.origin = '';
    return parsed;
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const assetId = typeof input?.assetId === 'string' ? input.assetId.trim() : '';
    if (!assetId) return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', 'invalid_request');

    try {
      tabRegistry.assertCanAccess(assetId, TabCaller.fromToolState(this.state));
    } catch {
      return { successBoolean: false, responseString: TabAccessPolicy.refusalMessage };
    }

    try {
      const service = this.serviceProvider();
      await service.initialize();

      const agentIdentity = this.credentialAccess.attributableAgentIdFrom((this.state as any)?.metadata, this.executionContext);
      const agentId = agentIdentity ?? this.credentialAccess.agentIdFrom((this.state as any)?.metadata, this.executionContext);
      const { target, reason, siteMatchFailureReason, itemId } = await this.findTarget(service, input, agentId, agentIdentity, assetId);
      if (!target) return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', reason ?? 'not_found', { siteMatchFailureReason, itemId });

      const result = await this.handlerFactory(service, this.credentialAccess).handle({
        accountId:            target.accountId,
        humanItem:            target.humanItem,
        tabId:                assetId,
        agentId,
        executionContext: this.executionContext,
        origin:               target.origin,
        displayNameCandidate: target.displayNameCandidate,
        submit: input?.submit === true,
      });

      const accountName = target.humanItem ? 'Saved login' : result.accountNameSafe ? target.accountName : 'Website login';
      const fillReason = result.reason ?? (result.allowed ? undefined : 'policy_denied');
      return this.response(result.filled, accountName, target.origin, fillReason, result);
    } catch {
      return this.response(false, 'Website login', this.websiteLoginMetadata.originFrom(input?.origin) ?? 'unknown', 'unavailable');
    }
  }

  private async findTarget(service: WebsiteLoginService, input: any, agentId: string, agentIdentity: string | null, tabId: string): Promise<WebsiteLoginTargetLookup> {
    const requestedAccountId = typeof input?.account_id === 'string'
      ? input.account_id.trim()
      : typeof input?.accountId === 'string' ? input.accountId.trim() : '';
    // R3-03: any supplied origin (even blank) is a pin; only an omitted origin defaults to the tab.
    const originSupplied = input?.origin !== undefined && input?.origin !== null;
    const suppliedSite = originSupplied ? String(input.origin).trim() : undefined;
    const tabUrl = this.tabViewManager.getWebContents(tabId)?.getURL();
    const tabOrigin = this.websiteLoginMetadata.concreteOriginFrom(tabUrl);
    if (!tabOrigin) return { target: null, reason: tabUrl ? 'origin_mismatch' : 'tab_unavailable' };
    // RR-02: a supplied origin pins the destination; it must be the tab's own origin, never just
    // another host the same saved (wildcard) rule would also allow.
    if (suppliedSite !== undefined && this.websiteLoginMetadata.concreteOriginFrom(suppliedSite) !== tabOrigin) {
      return { target: null, reason: 'origin_mismatch', siteMatchFailureReason: 'different host' };
    }
    const requestedSite = suppliedSite ?? tabOrigin;

    const accounts = await service.getAccounts('website', { audience: 'agent', agentContext: this.executionContext });
    let missingUrl = false;
    let originMismatch = false;
    let notAllowed = false;
    let hiddenHumanSelected = false;
    let firstAllowedTarget: WebsiteLoginTarget | null = null;
    let callerOnlyTarget: WebsiteLoginTarget | null = null;
    let siteMatchFailureReason: string | undefined;
    let itemId: string | undefined;
    for (const account of accounts) {
      if (requestedAccountId && account.account_id !== requestedAccountId) continue;

      const humanLogin = account.humanItem === true;
      if (humanLogin && !agentIdentity) {
        if (requestedAccountId) hiddenHumanSelected = true;
        continue;
      }
      let humanPolicyValue: string | undefined;
      if (humanLogin) {
        const policy = await service.getIntegrationValue('website', 'agent_policy', account.account_id, { strict: true, agentContext: this.executionContext });
        humanPolicyValue = policy?.value;
        const policyObject = this.humanWebsiteLoginPolicy.parse(humanPolicyValue);
        const level = this.humanWebsiteLoginPolicy.levelForListing(humanPolicyValue, agentId);
        if (!policyObject || policyObject.askFirst || (level !== 'autofill' && level !== 'full')) {
          if (requestedAccountId) hiddenHumanSelected = true;
          continue;
        }
      }
      // Apply caller policy before surfacing an incomplete credential result;
      // an unauthorized handle must remain indistinguishable from a missing one.
      if (humanLogin && !account.connected) {
        if (requestedAccountId) return { target: null, reason: 'incomplete', itemId: this.websiteLoginMetadata.humanItemIdFromAccountId(account.account_id) ?? undefined };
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
        if (websiteUrls) savedSites = origins;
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
        if (requestedSite) {
          originMismatch = true;
          const failures = savedSites.map(site => this.websiteLoginMetadata.siteMatchFailureReason(site, requestedSite, humanLogin));
          siteMatchFailureReason ??= failures.find(value => value && value !== 'different host') ?? 'different host';
          if (humanLogin) itemId ??= this.websiteLoginMetadata.humanItemIdFromAccountId(account.account_id) ?? undefined;
        }
        continue;
      }
      if (!matches(matchingSite, tabOrigin)) {
        originMismatch = true;
        siteMatchFailureReason ??= this.websiteLoginMetadata.siteMatchFailureReason(matchingSite, tabOrigin, humanLogin) ?? 'different host';
        if (humanLogin) itemId ??= this.websiteLoginMetadata.humanItemIdFromAccountId(account.account_id) ?? undefined;
        continue;
      }
      // Choosing for the agent: skip logins it may not autofill. A named account still
      // reaches the handler, which refuses it with policy_denied.
      let callerOnly = false;
      if (humanLogin) {
        const policyHost = tabOrigin;
        const policyObject = this.humanWebsiteLoginPolicy.parse(humanPolicyValue);
        const level = this.humanWebsiteLoginPolicy.levelForFill(humanPolicyValue, agentId, policyHost);
        if (!policyObject || policyObject.askFirst || (level !== 'autofill' && level !== 'full')) continue;
      } else if (!requestedAccountId) {
        const access = await this.autofillAccess(service, account.account_id, agentId);
        if (!access.allowed) {
          notAllowed = true;
          continue;
        }
        callerOnly = access.callerOnly;
      }

      const candidate = !humanLogin && typeof account.label === 'string' ? account.label.trim() : '';
      const target = {
        accountId:            account.account_id,
        humanItem:            humanLogin,
        accountName:          this.displayNameFrom(candidate),
        origin:               tabOrigin,
        displayNameCandidate: candidate,
      };
      if (requestedAccountId) return { target };
      if (!firstAllowedTarget) firstAllowedTarget = target;
      // AgentItemWriter stores exactly the creator's ID in this allow-list for its new logins.
      // Prefer those only among the same-site candidates; otherwise retain the vault's existing
      // first-eligible-account ordering.
      if (requestedSite && callerOnly && !humanLogin && !callerOnlyTarget) callerOnlyTarget = target;
    }

    if (callerOnlyTarget || firstAllowedTarget) return { target: callerOnlyTarget ?? firstAllowedTarget };
    return {
      target: null,
      reason: hiddenHumanSelected ? 'not_found' : notAllowed ? 'policy_denied' : originMismatch ? 'origin_mismatch' : missingUrl ? 'missing_url' : 'not_found',
      ...(originMismatch ? { siteMatchFailureReason, itemId } : {}),
    };
  }

  /** Same metadata rule the fill handler enforces; a read failure propagates and fails closed. */
  private async autofillAccess(service: WebsiteLoginService, accountId: string, agentId: string): Promise<{ allowed: boolean; callerOnly: boolean }> {
    const access = await service.getIntegrationValue('website', 'llm_access', accountId, { strict: true, agentContext: this.executionContext });
    const agentsValue = await service.getIntegrationValue('website', 'agents', accountId, { strict: true, agentContext: this.executionContext });
    const agents = this.websiteLoginMetadata.agentAllowListFrom(agentsValue?.value);
    const level = this.credentialAccess.levelFor({
      storedLevel: agents === null ? 'none' : access?.value,
      agentId,
      agents:      agents === null ? undefined : agents,
    });
    return {
      allowed: level === 'autofill' || level === 'full',
      callerOnly: agents?.length === 1 && agents[0] === agentId,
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
    details: Partial<WebsiteLoginAutofillResult> & { siteMatchFailureReason?: string; itemId?: string } = {},
  ): VaultAutofillToolResponse {
    const fields = details.fields ?? { username: filled, password: filled };
    const outcomeReason = WebsiteLoginVisibleError.reason(details.outcome_reason);
    const result = {
      filled,
      accountName,
      origin,
      fields,
      submit_observed: details.submit_observed ?? false,
      authenticated: details.authenticated ?? false,
      outcome: details.outcome ?? 'unknown',
      outcome_reason: outcomeReason,
      visible_error: WebsiteLoginVisibleError.message(outcomeReason),
      ...(details.new_origin ? { new_origin: details.new_origin } : {}),
      ...(details.siteMatchFailureReason ? { siteMatchFailureReason: details.siteMatchFailureReason } : {}),
      ...(details.itemId ? { itemId: details.itemId } : {}),
      ...(reason ? { reason } : {}),
    };
    const prefix = reason === 'policy_denied' ? 'not allowed; ' : '';
    const nextStep = filled
      ? ' This tab stays restricted after sign-in: use its listed buttons (e.g. Continue) to finish, then open the site in a new tab to keep working.'
      : '';
    return {
      successBoolean: filled,
      responseString: `${ prefix }filled=${ filled }; fields=${ JSON.stringify(fields) }; submit_observed=${ result.submit_observed }; authenticated=${ result.authenticated }; outcome=${ result.outcome }; outcome_reason=${ result.outcome_reason }; accountName=${ JSON.stringify(accountName) }; origin=${ origin }${ reason ? `; reason=${ reason }` : '' }${ details.siteMatchFailureReason ? `; siteMatchFailureReason=${ details.siteMatchFailureReason }` : '' }${ details.itemId ? `; itemId=${ details.itemId }` : '' }${ result.visible_error !== 'No visible error.' ? `; visible_error=${ JSON.stringify(result.visible_error) }` : '' }${ nextStep }`,
      result,
      // Callers (ToolExecutor, the relay tunnel) show error text first; the structured result is not readable there.
      ...(filled ? {} : { error: this.refusalText.messageFor(reason ?? 'fill_failed', origin, details) }),
    };
  }
}
