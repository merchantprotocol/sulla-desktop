// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';

import type { IntegrationService, IntegrationValue } from '@pkg/agent/services/IntegrationService';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { HumanWebsiteLoginAutofillMetadata } from './HumanWebsiteLoginAutofillMetadata.js';
import type { WebsiteLoginSiteParts } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { AgentCredentialAccess } from '@pkg/agent/services/vaultAccessPolicy';
import type { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { AgentTabWebContentsResolver } from '@pkg/main/browserTabs/AgentTabWebContentsResolver';
import { configuredVaultBrokerProvider } from '@pkg/vault-broker/VaultBrokerServiceProvider';
import type { BrokerWebsiteLoginFillAction, LocalVaultBrokerClient } from '@pkg/vault-broker';

import { IsolatedWorldLoginFiller, VAULT_FILL_WORLD_ID } from './IsolatedWorldLoginFiller';
import type { IsolatedWorldFillTarget } from './IsolatedWorldLoginFiller';
import { MainProcessFillKey } from './MainProcessFillKey';
import { TabFillSingleFlight } from './TabFillSingleFlight';
import { WebsiteLoginPageScripts } from './WebsiteLoginPageScripts';
import { WebsiteLoginOutcomeContextStore } from './WebsiteLoginOutcomeContextStore';
import { WebsiteLoginFillOutcomeObserver } from './WebsiteLoginFillOutcomeObserver';
import type { WebsiteLoginFillObservation } from './WebsiteLoginFillOutcomeObserver';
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
type AutofillTabViewManager = Pick<BrowserTabViewManager, 'getWebContents'> & Partial<Pick<BrowserTabViewManager, 'wakeView'>>;

/**
 * Shared implementation for the existing vault:autofill IPC handler and the
 * in-process agent tool. The Vault item's access level is the permission gate;
 * Desktop and Vault both recheck the saved site before a page-encrypted fill.
 */
export class WebsiteLoginAutofillHandler {
  constructor(
    private readonly serviceProvider: () => WebsiteLoginService,
    tabViewManager: AutofillTabViewManager,
    private readonly vaultIsUnlocked: () => boolean,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly brokerProvider: () => WebsiteLoginFillBroker = () => configuredVaultBrokerProvider.requireConfiguredCredentialBroker(),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly singleFlight: TabFillSingleFlight<WebsiteLoginAutofillResult> = TabFillSingleFlight.processWide(),
    private readonly isolatedFiller: IsolatedWorldLoginFiller = new IsolatedWorldLoginFiller(websiteLoginMetadata),
    private readonly fillKeyFactory: () => Promise<MainProcessFillKey> = () => MainProcessFillKey.create(),
    private readonly humanLoginMetadata: HumanWebsiteLoginAutofillMetadata = new HumanWebsiteLoginAutofillMetadata(websiteLoginMetadata),
    private readonly pageScripts: WebsiteLoginPageScripts = new WebsiteLoginPageScripts(websiteLoginMetadata),
    private readonly outcomeObserver: WebsiteLoginFillOutcomeObserver = new WebsiteLoginFillOutcomeObserver(websiteLoginMetadata),
    private readonly resultFactory: WebsiteLoginAutofillResultFactory = new WebsiteLoginAutofillResultFactory(websiteLoginMetadata),
    private readonly tabResolver: AgentTabWebContentsResolver = new AgentTabWebContentsResolver(tabViewManager),
  ) {}

  async handle(input: WebsiteLoginAutofillInput, expectedWebContents?: WebContents): Promise<WebsiteLoginAutofillResult> {
    const accountId = typeof input?.accountId === 'string' ? input.accountId.trim() : '';
    const tabId = typeof input?.tabId === 'string' ? input.tabId.trim() : '';
    if (!accountId || !tabId) return this.finish(accountId, true, false, false, 'invalid_request');

    const resolvedTab = await this.tabResolver.resolve(tabId).catch(() => null);
    const webContents = resolvedTab?.webContents;
    if (!webContents || webContents.isDestroyed?.() || (expectedWebContents && expectedWebContents !== webContents)) {
      return this.finish(accountId, true, false, false, 'tab_unavailable');
    }

    // Same-tab writes are serialized so a second fill cannot overwrite the first.
    const requestKey = JSON.stringify([accountId, input.humanItem === true, input.agentId?.trim() || 'sulla', input.origin ?? null]);
    const outcome = await this.singleFlight.run(String(webContents.id), requestKey, (signal, deadline) =>
      this.fillOnce(input, accountId, tabId, signal, deadline, webContents));
    if ('busy' in outcome) return this.finish(accountId, true, false, false, 'fill_in_progress');
    if ('timedOut' in outcome) return this.finish(accountId, true, false, false, 'fill_failed', this.resultFactory.timedOutObservation());
    return outcome.result;
  }

  async inspectOutcome(tabId: string): Promise<WebsiteLoginFillObservation> {
    const resolvedTab = await this.tabResolver.resolve(tabId);
    const webContents = resolvedTab?.webContents;
    if (!webContents || webContents.isDestroyed?.()) return this.resultFactory.unknownObservation({ username: false, password: false });
    resolvedTab.wake();
    const contextStore = WebsiteLoginOutcomeContextStore.forWebContents(webContents as any, this.websiteLoginMetadata);
    const context = contextStore.getLoginOutcomeContext();
    if (!context) return this.resultFactory.unknownObservation({ username: false, password: false });
    return this.outcomeObserver.read(webContents as any, contextStore, context);
  }

  private async fillOnce(
    input: WebsiteLoginAutofillInput,
    accountId: string,
    tabId: string,
    signal: AbortSignal,
    deadline: number,
    expectedWebContents?: WebContents,
  ): Promise<WebsiteLoginAutofillResult> {
    const humanLogin = input.humanItem === true;
    const agentId = typeof input.agentId === 'string' && input.agentId.trim()
      ? input.agentId.trim()
      : this.credentialAccess.agentIdFrom(null, input.executionContext);
    const matchesSavedSite = (savedSite: unknown, target: unknown) => humanLogin
      ? this.websiteLoginMetadata.matchesHumanLoginSite(savedSite, target)
      : this.websiteLoginMetadata.matchesSite(savedSite, target);
    try {
      const service = this.serviceProvider();
      await service.initialize();

      const resolvedTab = await this.tabResolver.resolve(tabId);
      const webContents = resolvedTab?.webContents;
      if (!webContents || webContents.isDestroyed?.() || (expectedWebContents && expectedWebContents !== webContents)) {
        return this.finish(accountId, true, false, false, 'tab_unavailable');
      }
      const targetUrl = webContents.getURL();
      const outcomeContext = WebsiteLoginOutcomeContextStore.forWebContents(webContents as any, this.websiteLoginMetadata);
      const fillEpoch = outcomeContext.beginFill();
      let websiteUrl: IntegrationValue | null = null;
      try { websiteUrl = await service.getIntegrationValue('website', 'website_url', accountId, { agentContext: input.executionContext }); }
      catch { /* The Vault validates the item URL when it prepares the fill envelope. */ }
      let savedSites = [websiteUrl?.value].filter((value): value is string => Boolean(value));
      if (humanLogin) {
        try {
          const metadata = await this.humanLoginMetadata.forAccount(service, accountId, websiteUrl?.value ?? targetUrl, input.executionContext);
          savedSites = metadata.savedSites;
        } catch {
          savedSites = [targetUrl];
        }
      }
      if (!savedSites.length && targetUrl) savedSites = [targetUrl];
      savedSites = savedSites.filter(value => this.websiteLoginMetadata.originFrom(value) !== null);
      if (!savedSites.length) return this.finish(accountId, false, false, false, 'missing_url');

      if (input.origin !== undefined) {
        if (!savedSites.some(savedSite => matchesSavedSite(savedSite, input.origin))) {
          return this.finish(accountId, false, false, false, 'origin_mismatch');
        }
      }

      if (humanLogin) {
        if (!savedSites.some(savedSite => matchesSavedSite(savedSite, targetUrl))) {
          return this.finish(accountId, false, false, false, 'origin_mismatch');
        }
      }
      if (!this.vaultIsUnlocked()) return this.finish(accountId, true, false, false, 'vault_locked');

      // The supplied assetId must identify an existing tab exactly. No active-tab or fuzzy fallback.
      const targetOrigin = this.websiteLoginMetadata.originFrom(targetUrl);
      const savedSite = savedSites.find(value => matchesSavedSite(value, targetUrl));
      if (!targetOrigin || !savedSite) return this.finish(accountId, false, false, false, 'origin_mismatch');
      // Page code receives the concrete tab origin. The saved wildcard is used
      // for main-process site matching, never serialized as page authority.
      const savedSiteParts = this.websiteLoginMetadata.sitePartsFrom(targetOrigin);
      if (!savedSiteParts) return this.finish(accountId, false, false, false, 'missing_url');
      resolvedTab.wake();
      // Plain-http pages have no WebCrypto, so the page-key exchange below cannot run there.
      // Those pages are filled from the trusted side instead; https keeps the page-key path.
      if (this.isInsecurePage(targetUrl)) {
        // The view was woken above for both transports; plain HTTP uses the trusted side.
        return await this.fillFromTrustedSide(
          webContents as unknown as IsolatedWorldFillTarget, tabId, accountId, savedSite, savedSiteParts, targetOrigin,
          input.displayNameCandidate, signal, deadline, outcomeContext, fillEpoch, agentId || undefined, humanLogin,
        );
      }

      // The renderer creates the private half and only returns its public JWK.
      // The vault encrypts the credential for that key; the main process relays
      // only ciphertext into the page and receives a boolean from the fill.
      const keySlot = `__sullaVaultFill_${ randomUUID().replace(/-/g, '') }`;
      let keyConsumed = false;
      try {
        const publicKey = await this.executeIsolated(webContents as unknown as IsolatedWorldFillTarget,
          this.pageScripts.buildKeySetupScript(keySlot, savedSiteParts, humanLogin));
        // Non-loopback http pages never reach this path (filled from the trusted side above),
        // so a missing page key here is a fill failure, not an insecure page.
        if (!this.isPublicKey(publicKey)) return this.finish(accountId, true, false, false, 'fill_failed');

        const tabOrigin = this.websiteLoginMetadata.originFrom(webContents.getURL());
        if (!tabOrigin || !matchesSavedSite(savedSite, tabOrigin)) return this.finish(accountId, false, false, false, 'origin_mismatch');
        const action = await this.brokerProvider().prepareWebsiteLoginFill(
          accountId, publicKey, tabOrigin, input.displayNameCandidate, agentId || undefined, humanLogin || undefined,
        );
        if (!this.isPreparedAction(action)) return this.finish(accountId, true, false, false, 'fill_failed');

        // Do not use a key created for one page if navigation occurred while the
        // vault prepared the encrypted payload.
        if (webContents.getURL() !== targetUrl) return this.finish(accountId, false, false, false, 'origin_changed');
        if (!matchesSavedSite(savedSite, webContents.getURL())) return this.finish(accountId, false, false, false, 'origin_mismatch');
        // Past the deadline the caller has been answered and the slot is free: never write late.
        if (signal.aborted) return this.finish(accountId, true, false, false, 'fill_failed');

        const fillStartGeneration = outcomeContext.getDocumentGeneration();
        const attemptKey = `__sullaVaultSubmit_${ randomUUID().replace(/-/g, '') }`;
        const executionResult = await this.executeIsolated(webContents as unknown as IsolatedWorldFillTarget,
          this.pageScripts.buildFillScript(keySlot, savedSiteParts, action, humanLogin, deadline, attemptKey));
        keyConsumed = true;

        const fields = this.resultFactory.fieldsFromExecution(executionResult);
        const filled = fields.username && fields.password;
        if (!signal.aborted) outcomeContext.rememberLoginOutcomeContext(targetOrigin, fields, fillStartGeneration, fillEpoch);
        if (filled) {
          if (!signal.aborted) await this.isolatedFiller.submit(webContents as unknown as IsolatedWorldFillTarget, attemptKey, deadline);
          else await this.isolatedFiller.clearAttempt(webContents as unknown as IsolatedWorldFillTarget, attemptKey);
        }
        return this.finish(accountId, true, filled, action.accountNameSafe, filled ? undefined : 'fill_failed', this.resultFactory.unknownObservation(fields));
      } finally {
        if (!keyConsumed) await this.discardPageKey(webContents as unknown as IsolatedWorldFillTarget, keySlot);
      }
    } catch (error) {
      // Neither exception messages nor the raw page result are safe to log or return.
      return this.finish(accountId, true, false, false, 'unavailable');
    }
  }

  /**
   * Main holds a one-shot key, the vault encrypts for it exactly as for a page
   * key, and main writes the fields through an isolated world bound to the site.
   */
  private async fillFromTrustedSide(
    target: IsolatedWorldFillTarget,
    tabId: string,
    accountId: string,
    savedSite: string | undefined,
    savedSiteParts: WebsiteLoginSiteParts,
    tabOrigin: string,
    displayNameCandidate: string | undefined,
    signal: AbortSignal,
    deadline: number,
    outcomeContext: WebsiteLoginOutcomeContextStore,
    fillEpoch: number,
    agentId?: string,
    humanItem = false,
  ): Promise<WebsiteLoginAutofillResult> {
    const fillKey = await this.fillKeyFactory();
    let credentials: { username: string; password: string } | null = null;
    const matchesSavedSite = (url: unknown) => humanItem
      ? this.websiteLoginMetadata.matchesHumanLoginSite(savedSite, url)
      : this.websiteLoginMetadata.matchesSite(savedSite, url);
    try {
      const action = agentId
        ? await this.brokerProvider().prepareWebsiteLoginFill(accountId, fillKey.publicJwk(), tabOrigin, displayNameCandidate, agentId, humanItem)
        : await this.brokerProvider().prepareWebsiteLoginFill(accountId, fillKey.publicJwk(), tabOrigin, displayNameCandidate);
      if (!this.isPreparedAction(action)) return this.finish(accountId, true, false, false, 'fill_failed');

      // Navigation while the vault prepared the envelope: drop it unopened.
      if (!matchesSavedSite(target.getURL())) return this.finish(accountId, false, false, false, 'origin_changed');
      // The page went secure meanwhile (e.g. a same-host redirect to https): plaintext never goes into an https page.
      if (!this.isInsecurePage(target.getURL())) return this.finish(accountId, false, false, false, 'origin_changed');
      // Past the deadline the caller has been answered and the slot is free: drop the envelope unopened.
      if (signal.aborted) return this.finish(accountId, true, false, false, 'fill_failed');

      credentials = fillKey.open(action);
      if (!credentials) return this.finish(accountId, true, false, false, 'fill_failed');

      const attemptKey = `__sullaVaultSubmit_${ randomUUID().replace(/-/g, '') }`;
      const fillStartGeneration = outcomeContext.getDocumentGeneration();
      const fillResult = await this.isolatedFiller.fillFields(target, savedSiteParts, credentials, humanItem, deadline, attemptKey);
      if (fillResult.status === 'origin_changed') return this.finish(accountId, false, false, false, 'origin_changed');
      const filled = fillResult.fields.username && fillResult.fields.password;
      if (!signal.aborted) {
        outcomeContext.rememberLoginOutcomeContext(tabOrigin, fillResult.fields, fillStartGeneration, fillEpoch);
      }
      if (filled) {
        if (!signal.aborted) await this.isolatedFiller.submit(target, attemptKey, deadline);
        else await this.isolatedFiller.clearAttempt(target, attemptKey);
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
  ): WebsiteLoginAutofillResult {
    return this.resultFactory.finish(accountId, allowed, filled, accountNameSafe, reason, observation);
  }

  /** Plain-http pages outside loopback are not secure contexts, so the page key cannot be created. */
  private isInsecurePage(url: string): boolean {
    const site = this.websiteLoginMetadata.sitePartsFrom(url);
    if (!site || site.protocol !== 'http:') return false;
    const host = site.hostname.toLowerCase();
    return !(host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host));
  }

  private isLoopbackHttp(url: string): boolean {
    return this.websiteLoginMetadata.sitePartsFrom(url)?.protocol === 'http:' && this.websiteLoginMetadata.allowsHumanFillTransport(url);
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
