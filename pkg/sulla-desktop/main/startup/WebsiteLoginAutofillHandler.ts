// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import type { IntegrationService, IntegrationValue } from '@pkg/agent/services/IntegrationService';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import { CredentialCaptureGate } from '@pkg/main/browserTabs/CredentialCaptureGate';
import { CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { tabRegistry, type TabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { HumanWebsiteLoginPolicy } from '../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginPolicy.js';
import { HumanWebsiteLoginAutofillMetadata } from './HumanWebsiteLoginAutofillMetadata.js';
import type { WebsiteLoginSiteParts } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { AgentCredentialAccess } from '@pkg/agent/services/vaultAccessPolicy';
import type { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { configuredVaultBrokerProvider } from '@pkg/vault-broker/VaultBrokerServiceProvider';
import type { BrokerWebsiteLoginFillAction, LocalVaultBrokerClient } from '@pkg/vault-broker';
import { VaultBrokerError } from '@pkg/vault-broker';

import { IsolatedWorldLoginFiller, VAULT_FILL_WORLD_ID } from './IsolatedWorldLoginFiller';
import type { IsolatedWorldFillTarget } from './IsolatedWorldLoginFiller';
import { MainProcessFillKey } from './MainProcessFillKey';
import { TabFillSingleFlight } from './TabFillSingleFlight';
import { WebsiteLoginPageScripts } from './WebsiteLoginPageScripts';
import { WebsiteLoginFillOutcomeObserver } from './WebsiteLoginFillOutcomeObserver';
import type { WebsiteLoginFillObservation, WebsiteLoginFilledFields } from './WebsiteLoginFillOutcomeObserver';
import { WebsiteLoginAutofillResultFactory } from './WebsiteLoginAutofillResultFactory';
import type { WebsiteLoginAutofillResult } from './WebsiteLoginAutofillResultFactory';

export type { WebsiteLoginAutofillResult } from './WebsiteLoginAutofillResultFactory';

export interface WebsiteLoginAutofillInput {
  accountId?:             string;
  humanItem?:             boolean;
  tabId?:                 string;
  agentId?:               string;
  executionContext?:      ToolExecutionContext;
  origin?:                string;
  displayNameCandidate?:  string;
}

type WebsiteLoginService = Pick<IntegrationService, 'initialize' | 'getIntegrationValue'>;
type WebsiteLoginFillBroker = Pick<LocalVaultBrokerClient, 'prepareWebsiteLoginFill'>;
type AutofillTabViewManager = Pick<BrowserTabViewManager, 'getWebContents' | 'wakeView'>;

/**
 * Shared implementation for the existing vault:autofill IPC handler and the
 * in-process agent tool. Metadata policy stays in the main process; Desktop
 * and Vault both recheck the shared site matcher before a page-encrypted fill.
 */
export class WebsiteLoginAutofillHandler {
  constructor(
    private readonly serviceProvider: () => WebsiteLoginService,
    private readonly tabViewManager: AutofillTabViewManager,
    private readonly vaultIsUnlocked: () => boolean,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly brokerProvider: () => WebsiteLoginFillBroker = () => configuredVaultBrokerProvider.requireConfiguredCredentialBroker(),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly singleFlight: TabFillSingleFlight<WebsiteLoginAutofillResult> = TabFillSingleFlight.processWide(),
    private readonly isolatedFiller: IsolatedWorldLoginFiller = new IsolatedWorldLoginFiller(websiteLoginMetadata),
    private readonly fillKeyFactory: () => Promise<MainProcessFillKey> = () => MainProcessFillKey.create(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
    private readonly humanLoginMetadata: HumanWebsiteLoginAutofillMetadata = new HumanWebsiteLoginAutofillMetadata(websiteLoginMetadata, humanWebsiteLoginPolicy),
    private readonly pageScripts: WebsiteLoginPageScripts = new WebsiteLoginPageScripts(websiteLoginMetadata),
    private readonly tabs: Pick<TabRegistry, 'updateMeta'> = tabRegistry,
    private readonly captureGate = CredentialCaptureGate.processWide(),
    private readonly outcomeObserver: WebsiteLoginFillOutcomeObserver = new WebsiteLoginFillOutcomeObserver(websiteLoginMetadata),
    private readonly resultFactory: WebsiteLoginAutofillResultFactory = new WebsiteLoginAutofillResultFactory(websiteLoginMetadata),
  ) {}

  async handle(input: WebsiteLoginAutofillInput): Promise<WebsiteLoginAutofillResult> {
    const accountId = typeof input?.accountId === 'string' ? input.accountId.trim() : '';
    const tabId = typeof input?.tabId === 'string' ? input.tabId.trim() : '';
    if (!accountId || !tabId) return this.finish(accountId, true, false, false, 'invalid_request');

    // One fill per tab at a time: a duplicate concurrent request shares the running fill.
    const requestKey = JSON.stringify([accountId, input.humanItem === true, input.agentId?.trim() || 'sulla', input.origin ?? null]);
    const outcome = await this.singleFlight.run(tabId, requestKey, (signal, deadline) => this.fillOnce(input, accountId, tabId, signal, deadline));
    if ('busy' in outcome) return this.finish(accountId, true, false, false, 'fill_in_progress');
    // A fill that hung (page, vault or dialog) past the deadline: the slot is already free.
    if ('timedOut' in outcome) return this.finish(accountId, true, false, false, 'fill_failed', this.resultFactory.timedOutObservation());
    return outcome.result;
  }

  async inspectOutcome(tabId: string): Promise<WebsiteLoginFillObservation> {
    const webContents = this.tabViewManager.getWebContents(tabId);
    if (!webContents) return this.resultFactory.unknownObservation({ username: false, password: false });
    this.tabViewManager.wakeView(tabId);
    const documentGuard = CredentialFilledDocumentGuard.forWebContents(webContents as any, this.websiteLoginMetadata);
    const context = documentGuard.getLoginOutcomeContext();
    if (!context) return this.resultFactory.unknownObservation({ username: false, password: false });
    return this.outcomeObserver.read(webContents as any, documentGuard, context);
  }

  private async fillOnce(input: WebsiteLoginAutofillInput, accountId: string, tabId: string, signal: AbortSignal, deadline: number): Promise<WebsiteLoginAutofillResult> {
    if (!this.captureGate.canStartFill()) return this.finish('', false, false, false, 'screen_recording_active');
    const humanLogin = input.humanItem === true;
    const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : '';
    const matchesSavedSite = (savedSite: unknown, target: unknown) => humanLogin
      ? this.websiteLoginMetadata.matchesHumanLoginSite(savedSite, target)
      : this.websiteLoginMetadata.matchesSite(savedSite, target);
    if (humanLogin && !/^[A-Za-z0-9_.:-]{1,80}$/.test(agentId)) {
      return this.finish(accountId, false, false, false, 'policy_denied');
    }
    try {
      const service = this.serviceProvider();
      await service.initialize();

      let websiteUrl: IntegrationValue | null;
      try {
        websiteUrl = await service.getIntegrationValue('website', 'website_url', accountId, { strict: true, agentContext: input.executionContext });
      } catch {
        return this.finish(accountId, false, false, false, 'metadata_unavailable');
      }
      let savedSites = [websiteUrl?.value].filter((value): value is string => Boolean(value));
      let humanPolicyValue: string | undefined;
      if (humanLogin) {
        try {
          const metadata = await this.humanLoginMetadata.forAccount(service, accountId, websiteUrl?.value, input.executionContext);
          savedSites = metadata.savedSites;
          humanPolicyValue = metadata.policyValue;
        } catch {
          return this.finish(accountId, false, false, false, 'metadata_unavailable');
        }
      }
      savedSites = savedSites.filter(value => this.websiteLoginMetadata.originFrom(value) !== null);
      if (!savedSites.length) return this.finish(accountId, false, false, false, 'missing_url');

      if (input.origin !== undefined) {
        if (!savedSites.some(savedSite => matchesSavedSite(savedSite, input.origin))) {
          return this.finish(accountId, false, false, false, 'origin_mismatch', undefined, this.siteMismatchDetails(savedSites, input.origin, humanLogin, accountId));
        }
      }

      if (humanLogin) {
        const currentUrl = this.tabViewManager.getWebContents(tabId)?.getURL();
        if (!currentUrl) return this.finish(accountId, true, false, false, 'tab_unavailable');
        if (!savedSites.some(savedSite => matchesSavedSite(savedSite, currentUrl))) {
          return this.finish(accountId, false, false, false, 'origin_mismatch', undefined, this.siteMismatchDetails(savedSites, currentUrl, humanLogin, accountId));
        }
        if (!this.humanLoginMetadata.canFill(humanPolicyValue, agentId, currentUrl)) {
          return this.finish(accountId, false, false, false, 'policy_denied');
        }
      } else {
        // Keep agent-saved website login behavior unchanged on its legacy metadata gate.
        let accessValue: IntegrationValue | null;
        let agentsValue: IntegrationValue | null;
        try {
          accessValue = await service.getIntegrationValue('website', 'llm_access', accountId, { strict: true, agentContext: input.executionContext });
          agentsValue = await service.getIntegrationValue('website', 'agents', accountId, { strict: true, agentContext: input.executionContext });
        } catch {
          // A metadata read failure must not be confused with a legacy absent allow-list.
          return this.finish(accountId, false, false, false, 'metadata_unavailable');
        }
        const agents = this.websiteLoginMetadata.agentAllowListFrom(agentsValue?.value);
        const level = this.credentialAccess.levelFor({
          storedLevel: agents === null ? 'none' : accessValue?.value,
          agentId:     input.agentId?.trim() || 'sulla',
          agents:      agents === null ? undefined : agents,
        });
        if (level !== 'autofill' && level !== 'full') return this.finish(accountId, false, false, false, 'policy_denied');
      }
      if (!this.vaultIsUnlocked()) return this.finish(accountId, true, false, false, 'vault_locked');

      // The supplied assetId must identify an existing tab exactly. No active-tab or fuzzy fallback.
      const webContents = this.tabViewManager.getWebContents(tabId);
      if (!webContents) return this.finish(accountId, true, false, false, 'tab_unavailable');

      const targetUrl = webContents.getURL();
      const targetOrigin = this.websiteLoginMetadata.concreteOriginFrom(targetUrl);
      const savedSite = savedSites.find(value => matchesSavedSite(value, targetUrl));
      if (!targetOrigin || !savedSite || (input.origin && this.websiteLoginMetadata.concreteOriginFrom(input.origin) !== targetOrigin)) return this.finish(accountId, false, false, false, 'origin_mismatch', undefined, this.siteMismatchDetails(savedSites, targetUrl, humanLogin, accountId));
      if (humanLogin) {
        if (!this.humanLoginMetadata.canFill(humanPolicyValue, agentId, targetUrl)) {
          return this.finish(accountId, false, false, false, 'policy_denied');
        }
      }
      const savedSiteParts = this.websiteLoginMetadata.sitePartsFrom(targetOrigin);
      if (!savedSiteParts) return this.finish(accountId, false, false, false, 'missing_url');
      const documentGuard = CredentialFilledDocumentGuard.forWebContents(webContents as any, this.websiteLoginMetadata);
      if (documentGuard.isScriptedDocument()) return this.finish(accountId, false, false, false, 'page_scripted');
      if (humanLogin && this.isInsecurePage(targetUrl) && !this.isLoopbackHttp(targetUrl)) {
        return this.finish(accountId, false, false, false, 'policy_denied');
      }

      // Plain-http pages have no WebCrypto, so the page-key exchange below cannot run there.
      // Those pages are filled from the trusted side instead; https keeps the page-key path.
      if (this.isInsecurePage(targetUrl)) {
        // Same as the https path (executeJavaScript wakes the view): a slept tab cannot run the fill.
        this.tabViewManager.wakeView(tabId);
        return await this.fillFromTrustedSide(
          webContents as unknown as IsolatedWorldFillTarget, tabId, accountId, savedSiteParts, targetOrigin,
          input.displayNameCandidate, documentGuard, signal, deadline, agentId || undefined, humanLogin,
        );
      }

      this.tabViewManager.wakeView(tabId);
      // The renderer creates the private half in an isolated world and only returns its public JWK.
      // The vault encrypts the credential for that key; the main process relays
      // only ciphertext into the page and receives a boolean from the fill.
      const keySlot = `__sullaVaultFill_${ randomUUID().replace(/-/g, '') }`;
      const documentGeneration = documentGuard.getDocumentGeneration();
      let keyConsumed = false;
      try {
        const publicKey = await this.executeIsolated(webContents, this.pageScripts.buildKeySetupScript(keySlot, savedSiteParts, humanLogin));
        // Non-loopback http pages never reach this path (filled from the trusted side above),
        // so a missing page key here is a fill failure, not an insecure page.
        if (!this.isPublicKey(publicKey)) return this.finish(accountId, true, false, false, 'fill_failed');

        const tabOrigin = this.websiteLoginMetadata.concreteOriginFrom(webContents.getURL());
        if (tabOrigin !== targetOrigin) return this.finish(accountId, false, false, false, 'origin_mismatch', undefined, this.siteMismatchDetails(savedSites, tabOrigin, humanLogin, accountId));
        const action = await this.brokerProvider().prepareWebsiteLoginFill(
          accountId, publicKey, tabOrigin, input.displayNameCandidate, agentId || undefined, humanLogin || undefined,
        );
        if (!this.isPreparedAction(action)) return this.finish(accountId, true, false, false, 'fill_failed');

        // Do not use a key created for one page if navigation occurred while the
        // vault prepared the encrypted payload.
        if (documentGuard.getDocumentGeneration() !== documentGeneration) return this.finish(accountId, false, false, false, 'origin_changed');
        if (this.websiteLoginMetadata.concreteOriginFrom(webContents.getURL()) !== targetOrigin) {
          return this.finish(accountId, false, false, false, 'origin_mismatch', undefined,
            this.siteMismatchDetails(savedSites, webContents.getURL(), humanLogin, accountId));
        }
        // Past the deadline the caller has been answered and the slot is free: never write late.
        if (signal.aborted) return this.finish(accountId, true, false, false, 'fill_failed');

        if (documentGuard.isScriptedDocument()) return this.finish(accountId, false, false, false, 'page_scripted');
        if (!this.captureGate.canStartFill()) return this.finish('', false, false, false, 'screen_recording_active');
        // Mark before the renderer receives the fill action. This closes the
        // eval_js race while the page is applying the credential.
        documentGuard.markCredentialFilled(savedSiteParts, humanLogin);
        this.tabs.updateMeta(tabId, {
          url: this.websiteLoginMetadata.safeFilledDocumentUrl(webContents.getURL()),
          title: 'Credential-filled page',
        });

        const fillStartGeneration = documentGuard.getDocumentGeneration();
        const fillStartEpoch = documentGuard.getFillEpoch();
        const executionResult = await this.executeIsolated(webContents,
          this.pageScripts.buildFillScript(keySlot, savedSiteParts, action, humanLogin, deadline));
        keyConsumed = true;

        const fields = this.fieldsFromExecution(executionResult);
        const filled = fields.username && fields.password;
        if (!signal.aborted) {
          documentGuard.rememberLoginOutcomeContext(targetOrigin, fields, fillStartGeneration, fillStartEpoch);
        }
        return this.finish(accountId, true, filled, action.accountNameSafe, filled ? undefined : 'fill_failed', this.resultFactory.unknownObservation(fields));
      } finally {
        if (!keyConsumed) await this.discardPageKey(webContents, keySlot);
      }
    } catch (error) {
      if (error instanceof VaultBrokerError && error.code === 'approval_required') {
        return this.finish(accountId, false, false, false, 'approval_required');
      }
      // Neither exception messages nor the raw page result are safe to log or return.
      return this.finish(accountId, true, false, false, 'unavailable');
    }
  }

  /**
   * Main holds a one-shot key, the vault encrypts for it exactly as for a page
   * key, main opens the envelope and writes the fields through an isolated world
   * bound to the verified site. Only booleans and a reason code come back.
   */
  private async fillFromTrustedSide(
    target: IsolatedWorldFillTarget,
    tabId: string,
    accountId: string,
    savedSiteParts: WebsiteLoginSiteParts,
    tabOrigin: string,
    displayNameCandidate: string | undefined,
    documentGuard: CredentialFilledDocumentGuard,
    signal: AbortSignal,
    deadline: number,
    agentId?: string,
    humanItem = false,
  ): Promise<WebsiteLoginAutofillResult> {
    // Human-owned credentials never use the main-process HTTP plaintext fallback.
    if (humanItem) return this.finish(accountId, false, false, false, 'policy_denied');
    const fillKey = await this.fillKeyFactory();
    const documentGeneration = documentGuard.getDocumentGeneration();
    let credentials: { username: string; password: string } | null = null;
    try {
      const action = agentId
        ? await this.brokerProvider().prepareWebsiteLoginFill(accountId, fillKey.publicJwk(), tabOrigin, displayNameCandidate, agentId, humanItem)
        : await this.brokerProvider().prepareWebsiteLoginFill(accountId, fillKey.publicJwk(), tabOrigin, displayNameCandidate);
      if (!this.isPreparedAction(action)) return this.finish(accountId, true, false, false, 'fill_failed');
      if (documentGuard.isScriptedDocument()) return this.finish(accountId, false, false, false, 'page_scripted');

      // Navigation while the vault prepared the envelope: drop it unopened.
      if (documentGuard.getDocumentGeneration() !== documentGeneration) return this.finish(accountId, false, false, false, 'origin_changed');
      if (this.websiteLoginMetadata.concreteOriginFrom(target.getURL()) !== tabOrigin) return this.finish(accountId, false, false, false, 'origin_changed');
      // The page went secure meanwhile (e.g. a same-host redirect to https): plaintext never goes into an https page.
      if (!this.isInsecurePage(target.getURL())) return this.finish(accountId, false, false, false, 'origin_changed');
      // Past the deadline the caller has been answered and the slot is free: drop the envelope unopened.
      if (signal.aborted) return this.finish(accountId, true, false, false, 'fill_failed');

      credentials = fillKey.open(action);
      if (!credentials) return this.finish(accountId, true, false, false, 'fill_failed');

      if (documentGuard.isScriptedDocument()) return this.finish(accountId, false, false, false, 'page_scripted');
      if (!this.captureGate.canStartFill()) return this.finish('', false, false, false, 'screen_recording_active');
      documentGuard.markCredentialFilled(savedSiteParts, humanItem);
      this.tabs.updateMeta(tabId, {
        url: this.websiteLoginMetadata.safeFilledDocumentUrl(target.getURL()),
        title: 'Credential-filled page',
      });

      const fillStartGeneration = documentGuard.getDocumentGeneration();
      const fillStartEpoch = documentGuard.getFillEpoch();
      const fillResult = await this.isolatedFiller.fillFields(target, savedSiteParts, credentials, false, deadline);
      if (fillResult.status === 'origin_changed') return this.finish(accountId, false, false, false, 'origin_changed');
      const filled = fillResult.fields.username && fillResult.fields.password;
      if (!signal.aborted) {
        documentGuard.rememberLoginOutcomeContext(tabOrigin, fillResult.fields, fillStartGeneration, fillStartEpoch);
      }
      return this.finish(accountId, true, filled, action.accountNameSafe, filled ? undefined : 'fill_failed', this.resultFactory.unknownObservation(fillResult.fields));
    } finally {
      fillKey.dispose();
      if (credentials) {
        credentials.username = '';
        credentials.password = '';
      }
      credentials = null;
    }
  }

  private finish(
    accountId: string,
    allowed: boolean,
    filled: boolean,
    accountNameSafe = false,
    reason?: WebsiteLoginAutofillResult['reason'],
    observation?: WebsiteLoginFillObservation,
    siteMismatch?: { siteMatchFailureReason?: string; itemId?: string },
  ): WebsiteLoginAutofillResult {
    return this.resultFactory.finish(accountId, allowed, filled, accountNameSafe, reason, observation, siteMismatch);
  }

  private siteMismatchDetails(
    savedSites: readonly string[],
    tabUrl: unknown,
    humanLogin: boolean,
    accountId: string,
  ): { siteMatchFailureReason: string; itemId?: string } {
    return this.resultFactory.siteMismatchDetails(savedSites, tabUrl, humanLogin, accountId);
  }

  private fieldsFromExecution(value: unknown): WebsiteLoginFilledFields {
    return this.resultFactory.fieldsFromExecution(value);
  }

  /** Plain-http pages outside loopback are not secure contexts, so the page key cannot be created. */
  private isInsecurePage(url: string): boolean {
    const site = this.websiteLoginMetadata.sitePartsFrom(url);
    if (!site || site.protocol !== 'http:') return false;
    const host = site.hostname.toLowerCase();
    return !(host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host));
  }

  private isLoopbackHttp(url: string): boolean {
    const site = this.websiteLoginMetadata.sitePartsFrom(url);
    if (!site || site.protocol !== 'http:') return false;
    const host = site.hostname.toLowerCase();
    return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
  }

  private isPublicKey(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const key = value as Record<string, unknown>;
    return key.kty === 'RSA' && key.alg === 'RSA-OAEP-256' && typeof key.n === 'string' && typeof key.e === 'string';
  }

  private isPreparedAction(value: unknown): value is BrokerWebsiteLoginFillAction {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const action = value as Partial<BrokerWebsiteLoginFillAction>;
    const encoded = (candidate: unknown, maxLength: number) => typeof candidate === 'string' &&
      candidate.length <= maxLength && /^[A-Za-z0-9_-]+$/.test(candidate);
    return action.version === 1 && encoded(action.encryptedKey, 2_048) && encoded(action.iv, 64) &&
      encoded(action.ciphertext, 600_000) && typeof action.accountNameSafe === 'boolean';
  }

  private executeIsolated(target: IsolatedWorldFillTarget, code: string): Promise<unknown> {
    return target.executeJavaScriptInIsolatedWorld(VAULT_FILL_WORLD_ID, [{ code }], false);
  }

  private async discardPageKey(target: IsolatedWorldFillTarget, keySlot: string): Promise<void> {
    try {
      await this.executeIsolated(target, `delete window[${ JSON.stringify(keySlot) }]; true;`);
    } catch {
      // Key disposal must not expose a page result or a potentially sensitive error.
    }
  }

}
