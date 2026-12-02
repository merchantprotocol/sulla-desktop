// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash, randomUUID } from 'node:crypto';

import Logging from '@pkg/utils/logging';

import type { IntegrationService, IntegrationValue } from '@pkg/agent/services/IntegrationService';
import { CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import type { WebsiteLoginSiteParts } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { AgentCredentialAccess } from '@pkg/agent/services/vaultAccessPolicy';
import type { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { configuredVaultBrokerProvider } from '@pkg/vault-broker/VaultBrokerServiceProvider';
import type { BrokerWebsiteLoginFillAction, LocalVaultBrokerClient } from '@pkg/vault-broker';

import { IsolatedWorldLoginFiller } from './IsolatedWorldLoginFiller';
import type { IsolatedWorldFillTarget } from './IsolatedWorldLoginFiller';
import { MainProcessFillKey } from './MainProcessFillKey';
import { TabFillSingleFlight } from './TabFillSingleFlight';


const console = Logging.sulla;

export interface WebsiteLoginAutofillInput {
  accountId?:             string;
  tabId?:                 string;
  agentId?:               string;
  origin?:                string;
  displayNameCandidate?:  string;
}

/** The main-process handler exposes only decisions, never a page result or credential. */
export interface WebsiteLoginAutofillResult {
  allowed:         boolean;
  filled:          boolean;
  accountNameSafe: boolean;
  reason?:         'policy_denied' | 'missing_url' | 'origin_mismatch' | 'metadata_unavailable' | 'vault_locked' | 'tab_unavailable' | 'fill_failed' | 'origin_changed' | 'fill_in_progress' | 'invalid_request' | 'unavailable' | 'page_scripted';
}

type WebsiteLoginService = Pick<IntegrationService, 'initialize' | 'getIntegrationValue'>;
type WebsiteLoginFillBroker = Pick<LocalVaultBrokerClient, 'prepareWebsiteLoginFill'>;
type AutofillTabViewManager = Pick<BrowserTabViewManager, 'getWebContents' | 'executeJavaScript' | 'wakeView'>;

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
  ) {}

  async handle(input: WebsiteLoginAutofillInput): Promise<WebsiteLoginAutofillResult> {
    const accountId = typeof input?.accountId === 'string' ? input.accountId.trim() : '';
    const tabId = typeof input?.tabId === 'string' ? input.tabId.trim() : '';
    if (!accountId || !tabId) return this.finish(accountId, true, false, false, 'invalid_request');

    // One fill per tab at a time: a duplicate concurrent request shares the running fill.
    const requestKey = JSON.stringify([accountId, input.agentId?.trim() || 'sulla', input.origin ?? null]);
    const outcome = await this.singleFlight.run(tabId, requestKey, signal => this.fillOnce(input, accountId, tabId, signal));
    if ('busy' in outcome) return this.finish(accountId, true, false, false, 'fill_in_progress');
    // A fill that hung (page, vault or dialog) past the deadline: the slot is already free.
    if ('timedOut' in outcome) return this.finish(accountId, true, false, false, 'fill_failed');
    return outcome.result;
  }

  private async fillOnce(input: WebsiteLoginAutofillInput, accountId: string, tabId: string, signal: AbortSignal): Promise<WebsiteLoginAutofillResult> {
    try {
      const service = this.serviceProvider();
      await service.initialize();

      let websiteUrl: IntegrationValue | null;
      try {
        websiteUrl = await service.getIntegrationValue('website', 'website_url', accountId, { strict: true });
      } catch {
        return this.finish(accountId, false, false, false, 'metadata_unavailable');
      }
      const savedSite = websiteUrl?.value;
      const savedOrigin = this.websiteLoginMetadata.originFrom(savedSite);
      const savedSiteParts = this.websiteLoginMetadata.sitePartsFrom(savedSite);
      if (!savedOrigin || !savedSiteParts) return this.finish(accountId, false, false, false, 'missing_url');

      if (input.origin !== undefined) {
        if (!this.websiteLoginMetadata.matchesSite(savedSite, input.origin)) return this.finish(accountId, false, false, false, 'origin_mismatch');
      }

      let accessValue: IntegrationValue | null;
      let agentsValue: IntegrationValue | null;
      try {
        accessValue = await service.getIntegrationValue('website', 'llm_access', accountId, { strict: true });
        agentsValue = await service.getIntegrationValue('website', 'agents', accountId, { strict: true });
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
      if (!this.vaultIsUnlocked()) return this.finish(accountId, true, false, false, 'vault_locked');

      // The supplied assetId must identify an existing tab exactly. No active-tab or fuzzy fallback.
      const webContents = this.tabViewManager.getWebContents(tabId);
      if (!webContents) return this.finish(accountId, true, false, false, 'tab_unavailable');

      const targetUrl = webContents.getURL();
      const targetOrigin = this.websiteLoginMetadata.originFrom(targetUrl);
      if (!targetOrigin || !this.websiteLoginMetadata.matchesSite(savedSite, targetUrl)) return this.finish(accountId, false, false, false, 'origin_mismatch');
      const documentGuard = CredentialFilledDocumentGuard.forWebContents(webContents as any);
      if (documentGuard.isScriptedDocument()) return this.finish(accountId, false, false, false, 'page_scripted');

      // Plain-http pages have no WebCrypto, so the page-key exchange below cannot run there.
      // Those pages are filled from the trusted side instead; https keeps the page-key path.
      if (this.isInsecurePage(targetUrl)) {
        // Same as the https path (executeJavaScript wakes the view): a slept tab cannot run the fill.
        this.tabViewManager.wakeView(tabId);
        return await this.fillFromTrustedSide(webContents as unknown as IsolatedWorldFillTarget, accountId, savedSite, savedSiteParts, targetOrigin, input.displayNameCandidate, documentGuard, signal);
      }

      // The renderer creates the private half and only returns its public JWK.
      // The vault encrypts the credential for that key; the main process relays
      // only ciphertext into the page and receives a boolean from the fill.
      const keySlot = `__sullaVaultFill_${ randomUUID().replace(/-/g, '') }`;
      let keyConsumed = false;
      try {
        const publicKey = await this.tabViewManager.executeJavaScript(tabId, this.buildKeySetupScript(keySlot, savedSiteParts));
        // Non-loopback http pages never reach this path (filled from the trusted side above),
        // so a missing page key here is a fill failure, not an insecure page.
        if (!this.isPublicKey(publicKey)) return this.finish(accountId, true, false, false, 'fill_failed');

        const tabOrigin = this.websiteLoginMetadata.originFrom(webContents.getURL());
        if (!tabOrigin || !this.websiteLoginMetadata.matchesSite(savedSite, tabOrigin)) return this.finish(accountId, false, false, false, 'origin_mismatch');
        const action = await this.brokerProvider().prepareWebsiteLoginFill(
          accountId,
          publicKey,
          tabOrigin,
          input.displayNameCandidate,
        );
        if (!this.isPreparedAction(action)) return this.finish(accountId, true, false, false, 'fill_failed');

        // Do not use a key created for one page if navigation occurred while the
        // vault prepared the encrypted payload.
        if (!this.websiteLoginMetadata.matchesSite(savedSite, webContents.getURL())) return this.finish(accountId, false, false, false, 'origin_mismatch');
        // Past the deadline the caller has been answered and the slot is free: never write late.
        if (signal.aborted) return this.finish(accountId, true, false, false, 'fill_failed');

        if (documentGuard.isScriptedDocument()) return this.finish(accountId, false, false, false, 'page_scripted');
        // Mark before the renderer receives the fill action. This closes the
        // eval_js race while the page is applying the credential.
        documentGuard.markCredentialFilled();

        const executionResult = await this.tabViewManager.executeJavaScript(
          tabId,
          this.buildFillScript(keySlot, savedSiteParts, action),
        );
        keyConsumed = true;

        const filled = executionResult === true;
        return this.finish(accountId, true, filled, action.accountNameSafe, filled ? undefined : 'fill_failed');
      } finally {
        if (!keyConsumed) await this.discardPageKey(tabId, keySlot);
      }
    } catch {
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
    accountId: string,
    savedSite: string | undefined,
    savedSiteParts: WebsiteLoginSiteParts,
    tabOrigin: string,
    displayNameCandidate: string | undefined,
    documentGuard: CredentialFilledDocumentGuard,
    signal: AbortSignal,
  ): Promise<WebsiteLoginAutofillResult> {
    const fillKey = await this.fillKeyFactory();
    let credentials: { username: string; password: string } | null = null;
    try {
      const action = await this.brokerProvider().prepareWebsiteLoginFill(accountId, fillKey.publicJwk(), tabOrigin, displayNameCandidate);
      if (!this.isPreparedAction(action)) return this.finish(accountId, true, false, false, 'fill_failed');
      if (documentGuard.isScriptedDocument()) return this.finish(accountId, false, false, false, 'page_scripted');

      // Navigation while the vault prepared the envelope: drop it unopened.
      if (!this.websiteLoginMetadata.matchesSite(savedSite, target.getURL())) return this.finish(accountId, false, false, false, 'origin_changed');
      // The page went secure meanwhile (e.g. a same-host redirect to https): plaintext never goes into an https page.
      if (!this.isInsecurePage(target.getURL())) return this.finish(accountId, false, false, false, 'origin_changed');
      // Past the deadline the caller has been answered and the slot is free: drop the envelope unopened.
      if (signal.aborted) return this.finish(accountId, true, false, false, 'fill_failed');

      credentials = fillKey.open(action);
      if (!credentials) return this.finish(accountId, true, false, false, 'fill_failed');

      if (documentGuard.isScriptedDocument()) return this.finish(accountId, false, false, false, 'page_scripted');
      documentGuard.markCredentialFilled();

      const outcome = await this.isolatedFiller.fill(target, savedSiteParts, credentials);
      if (outcome === 'origin_changed') return this.finish(accountId, false, false, false, 'origin_changed');
      const filled = outcome === 'filled';
      return this.finish(accountId, true, filled, action.accountNameSafe, filled ? undefined : 'fill_failed');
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
  ): WebsiteLoginAutofillResult {
    if (accountId) {
      // Legacy account IDs can encode usernames; keep the audit reference opaque.
      const accountRef = createHash('sha256').update(accountId).digest('hex').slice(0, 12);
      console.log(`[Vault] Autofill ${ filled ? 'succeeded' : 'failed' } for account ${ accountRef }`);
    }

    return { allowed, filled, accountNameSafe, ...(reason ? { reason } : {}) };
  }

  /** Plain-http pages outside loopback are not secure contexts, so the page key cannot be created. */
  private isInsecurePage(url: string): boolean {
    const site = this.websiteLoginMetadata.sitePartsFrom(url);
    if (!site || site.protocol !== 'http:') return false;
    const host = site.hostname.toLowerCase();
    return !(host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host));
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

  private async discardPageKey(tabId: string, keySlot: string): Promise<void> {
    try {
      await this.tabViewManager.executeJavaScript(tabId, `delete window[${ JSON.stringify(keySlot) }]; true;`);
    } catch {
      // Key disposal must not expose a page result or a potentially sensitive error.
    }
  }

  /** Returns a public JWK only; the private key never crosses the renderer boundary. */
  private buildKeySetupScript(keySlot: string, savedSite: WebsiteLoginSiteParts): string {
    const matchesSiteSource = this.websiteLoginMetadata.browserMatcherSource();
    return `
      (async function() {
        var keySlot = ${ JSON.stringify(keySlot) };
        var matchesSite = ${ matchesSiteSource };
        var savedSite = ${ JSON.stringify(savedSite) };
        try {
          var bridge = window.sullaBridge;
          if (!matchesSite(savedSite, {
            protocol: window.location.protocol,
            hostname: window.location.hostname,
            port: window.location.port
          }) || !window.crypto || !window.crypto.subtle ||
              !bridge || typeof bridge.detectLoginForm !== 'function' || typeof bridge.setValue !== 'function') return null;
          var form = bridge.detectLoginForm();
          if (!form || !form.hasLoginForm || !form.usernameHandle || !form.passwordHandle) return null;
          var pair = await window.crypto.subtle.generateKey({
            name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'
          }, false, ['encrypt', 'decrypt']);
          Object.defineProperty(window, keySlot, { configurable: true, enumerable: false, value: pair.privateKey });
          try {
            return await window.crypto.subtle.exportKey('jwk', pair.publicKey);
          } catch {
            delete window[keySlot];
            return null;
          }
        } catch {
          return null;
        }
      })();
    `;
  }

  /** Decrypts only inside the target page and returns the bridge's boolean. */
  private buildFillScript(keySlot: string, savedSite: WebsiteLoginSiteParts, action: BrokerWebsiteLoginFillAction): string {
    const matchesSiteSource = this.websiteLoginMetadata.browserMatcherSource();
    const encryptedAction = JSON.stringify({
      version: action.version,
      encryptedKey: action.encryptedKey,
      iv: action.iv,
      ciphertext: action.ciphertext,
    });
    return `
      (async function() {
        var keySlot = ${ JSON.stringify(keySlot) };
        var privateKey = window[keySlot];
        var matchesSite = ${ matchesSiteSource };
        var savedSite = ${ JSON.stringify(savedSite) };
        try { delete window[keySlot]; } catch {}
        var aesKey = null;
        var wrappedKey = null;
        var iv = null;
        var encrypted = null;
        var plaintextBytes = null;
        var plaintext = '';
        var credentials = null;
        try {
          if (!privateKey || !window.crypto || !window.crypto.subtle || !matchesSite(savedSite, {
            protocol: window.location.protocol,
            hostname: window.location.hostname,
            port: window.location.port
          })) return false;
          var action = ${ encryptedAction };
          var decode = function(value) {
            var binary = window.atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
            var bytes = new Uint8Array(binary.length);
            for (var index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
            return bytes;
          };
          wrappedKey = decode(action.encryptedKey);
          iv = decode(action.iv);
          encrypted = decode(action.ciphertext);
          var rawKey = await window.crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, wrappedKey);
          aesKey = await window.crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
          new Uint8Array(rawKey).fill(0);
          plaintextBytes = new Uint8Array(await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, aesKey, encrypted));
          plaintext = new TextDecoder().decode(plaintextBytes);
          credentials = JSON.parse(plaintext);
          if (!credentials || typeof credentials.username !== 'string' || !credentials.username ||
              typeof credentials.password !== 'string' || !credentials.password) return false;
          var bridge = window.sullaBridge;
          if (!bridge || typeof bridge.detectLoginForm !== 'function' || typeof bridge.setValue !== 'function') return false;
          var form = bridge.detectLoginForm();
          if (!form || !form.hasLoginForm || !form.usernameHandle || !form.passwordHandle) return false;
          if (typeof bridge.markCredentialField !== 'function' ||
              !bridge.markCredentialField(form.usernameHandle) || !bridge.markCredentialField(form.passwordHandle)) return false;
          var usernameOk = bridge.setValue(form.usernameHandle, credentials.username);
          var passwordOk = bridge.setValue(form.passwordHandle, credentials.password);
          return Boolean(usernameOk && passwordOk);
        } catch {
          return false;
        } finally {
          if (wrappedKey) wrappedKey.fill(0);
          if (iv) iv.fill(0);
          if (encrypted) encrypted.fill(0);
          if (plaintextBytes) plaintextBytes.fill(0);
          if (credentials && typeof credentials === 'object') {
            credentials.username = '';
            credentials.password = '';
          }
          plaintext = '';
          credentials = null;
          aesKey = null;
          privateKey = null;
        }
      })();
    `;
  }
}
