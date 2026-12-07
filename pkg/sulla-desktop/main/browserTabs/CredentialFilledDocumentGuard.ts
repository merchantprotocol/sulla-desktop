// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import type { WebsiteLoginSiteParts } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';

const GUARD_KEY = Symbol('sulla.credentialFilledDocumentGuard');

export const CREDENTIAL_SCREENSHOT_REFUSAL = 'Screenshots are unavailable on a vault-filled tab.';

export type AgentJavaScriptDecision = 'allowed' | 'credential_filled' | 'password_field_filled' | 'inspection_failed';

export interface CredentialFilledOutcomeContext {
  origin: string;
  fields: { username: boolean; password: boolean };
  documentGeneration: number;
  fillEpoch: number;
}

/**
 * Per-WebContents state for the current top-level document. A guard is attached
 * to the WebContents object itself so browser tools and vault autofill share the
 * same state without a module-level registry.
 */
export class CredentialFilledDocumentGuard {
  private static fillRevision = 0;
  private static readonly protectedCookieHosts = new Set<string>();

  /** Cookies remain in the shared session after their source tab is closed. */
  static noteProtectedCookieOrigin(url: string): void {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        this.protectedCookieHosts.add(parsed.hostname);
      }
    } catch { /* No HTTP cookie origin. */ }
  }

  static isProtectedCookieDomain(domain: string): boolean {
    const normalized = domain.toLowerCase().replace(/^\./, '');
    if (!normalized) return false;
    for (const host of this.protectedCookieHosts) {
      if (host === normalized || host.endsWith(`.${ normalized }`) || normalized.endsWith(`.${ host }`)) return true;
    }
    return false;
  }

  /** Detect fills that start and disappear during an asynchronous read. */
  static getFillRevision(): number {
    return this.fillRevision;
  }

  static isTainted(webContents: WebContents): boolean {
    const holder = webContents as WebContents & { [GUARD_KEY]?: CredentialFilledDocumentGuard };
    return holder[GUARD_KEY]?.isCredentialFillTainted() === true;
  }

  private credentialFilled = false;
  /** Sticky for this WebContents: redirects can reflect credentials after the source document navigates. */
  private credentialFillTaint = false;
  private filledOrigin?: string;
  private fillEpoch = 0;
  private loginOutcomeContext: CredentialFilledOutcomeContext | undefined;
  private loginOutcomeRead?: { result: Promise<unknown>; settled: Promise<void> };
  private committedOrigin: string | null = null;
  private readonly fillListeners = new Set<() => void>();
  private openerGuard?: CredentialFilledDocumentGuard;
  private readonly descendants = new Set<CredentialFilledDocumentGuard>();
  private scripted = false;
  private documentGeneration = 0;
  private readonly eventTarget: {
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  };

  private readonly onNavigate = (_event: unknown, url: unknown): void => {
    if (this.isCredentialFillTainted()) this.noteCurrentCookieOrigin();
    this.clearForNewDocument();
    // Content stays restricted for this WebContents; the committed origin only feeds the fill outcome.
    this.committedOrigin = this.websiteLoginMetadata.concreteOriginFrom(url);
  };
  private readonly onDestroyed = (): void => {
    this.loginOutcomeContext = undefined;
    this.clearForNewDocument();
    this.openerGuard?.descendants.delete(this);
    this.eventTarget.removeListener?.('did-navigate', this.onNavigate);
    this.eventTarget.removeListener?.('destroyed', this.onDestroyed);
  };

  private constructor(
    private readonly webContents: WebContents,
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
  ) {
    this.eventTarget = webContents as unknown as CredentialFilledDocumentGuard['eventTarget'];
    this.eventTarget.on?.('did-navigate', this.onNavigate);
    this.eventTarget.on?.('destroyed', this.onDestroyed);
  }

  static forWebContents(
    webContents: WebContents,
    websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
  ): CredentialFilledDocumentGuard {
    const holder = webContents as WebContents & { [GUARD_KEY]?: CredentialFilledDocumentGuard };
    const existing = holder[GUARD_KEY];
    if (existing) return existing;

    const guard = new CredentialFilledDocumentGuard(webContents, websiteLoginMetadata);
    Object.defineProperty(holder, GUARD_KEY, { configurable: false, enumerable: false, value: guard });
    return guard;
  }

  isCredentialFilledDocument(): boolean {
    return this.credentialFilled;
  }

  /** Native popups can receive detail from any live filled opener. */
  hasLiveCredentialFilledDocumentInOpenerChain(): boolean {
    return this.isCredentialFilledDocument() || this.openerGuard?.hasLiveCredentialFilledDocumentInOpenerChain() === true;
  }

  /** Agent-visible URLs, logs and network events stay redacted after a credential-bearing navigation. */
  isCredentialFillTainted(): boolean {
    return this.credentialFillTaint || this.openerGuard?.isCredentialFillTainted() === true;
  }

  getCredentialFilledProjection(): { title: string; url: string } | null {
    if (!this.isCredentialFillTainted()) return null;
    let url = '';
    try { url = this.websiteLoginMetadata.safeFilledDocumentUrl(this.webContents.getURL()); } catch { /* No usable origin. */ }
    return { title: 'Credential-filled page', url };
  }

  /** Latch existing and future popups when the opener is filled. */
  inheritCredentialTaintFrom(opener: CredentialFilledDocumentGuard): void {
    this.openerGuard?.descendants.delete(this);
    this.openerGuard = opener;
    opener.descendants.add(this);
    if (opener.isCredentialFillTainted()) this.latchCredentialExposure(opener.filledOrigin);
  }

  isScriptedDocument(): boolean {
    return this.scripted;
  }

  getDocumentGeneration(): number {
    return this.documentGeneration;
  }

  onCredentialFill(listener: () => void): () => void {
    this.fillListeners.add(listener);
    return () => { this.fillListeners.delete(listener) };
  }

  getFillEpoch(): number {
    return this.fillEpoch;
  }

  rememberLoginOutcomeContext(
    origin: string,
    fields: { username: boolean; password: boolean },
    documentGeneration: number,
    expectedFillEpoch: number,
  ): void {
    // A timed-out fill can finish after a later fill has replaced its context.
    // In that case it must neither publish its own result nor clear the newer one.
    if (expectedFillEpoch !== this.fillEpoch) return;

    let currentOrigin: string | null = null;
    try { currentOrigin = this.websiteLoginMetadata.concreteOriginFrom(this.webContents.getURL()); } catch { /* No live document. */ }
    if (!this.isCredentialFillTainted() || !fields.username || !fields.password ||
        documentGeneration !== this.documentGeneration || this.websiteLoginMetadata.concreteOriginFrom(origin) !== origin ||
        currentOrigin !== origin) {
      this.loginOutcomeContext = undefined;
      return;
    }
    this.loginOutcomeContext = {
      origin,
      fields: { username: true, password: true },
      documentGeneration,
      fillEpoch: expectedFillEpoch,
    };
  }

  /** Share one pending renderer observation among concurrent callers for this tab. */
  coalesceLoginOutcomeRead<T>(start: () => { result: Promise<T>; settled: Promise<void> }): Promise<T> {
    if (this.loginOutcomeRead) return this.loginOutcomeRead.result as Promise<T>;

    const next = start();
    const inFlight = { result: next.result, settled: next.settled };
    this.loginOutcomeRead = inFlight;
    const clear = (): void => {
      if (this.loginOutcomeRead === inFlight) this.loginOutcomeRead = undefined;
    };
    void next.settled.then(clear, clear);
    return next.result;
  }

  getLoginOutcomeContext(): CredentialFilledOutcomeContext | null {
    const context = this.loginOutcomeContext;
    return context ? { ...context, fields: { ...context.fields } } : null;
  }

  getCommittedOrigin(): string | null {
    return this.committedOrigin;
  }

  markCredentialFilled(site?: WebsiteLoginSiteParts, _humanItem = false): void {
    CredentialFilledDocumentGuard.fillRevision++;
    this.loginOutcomeContext = undefined;
    this.credentialFilled = true;
    const origin = site && this.websiteLoginMetadata.concreteOriginFrom(
      `${ site.protocol }//${ site.hostname }${ site.port ? `:${ site.port }` : '' }`,
    );
    this.latchCredentialExposure(origin ?? undefined);
  }

  private latchCredentialExposure(origin?: string): void {
    this.fillEpoch++;
    this.credentialFillTaint = true;
    this.filledOrigin = origin;
    this.noteCurrentCookieOrigin();
    for (const descendant of this.descendants) descendant.latchCredentialExposure(origin);
    for (const listener of this.fillListeners) listener();
  }

  private noteCurrentCookieOrigin(): void {
    try {
      CredentialFilledDocumentGuard.noteProtectedCookieOrigin(this.webContents.getURL());
    } catch { /* No live URL. */ }
  }

  /**
   * Atomically authorize the agent script relative to fill state. Call only
   * after the caller's fixed, non-secret filled-password probe has completed.
   */
  authorizeAgentJavaScript(hasFilledPasswordField: boolean | null): AgentJavaScriptDecision {
    if (this.isCredentialFillTainted()) return 'credential_filled';
    if (hasFilledPasswordField === null) return 'inspection_failed';
    if (hasFilledPasswordField) return 'password_field_filled';
    this.scripted = true;
    return 'allowed';
  }

  clearForNewDocument(): void {
    this.documentGeneration++;
    this.credentialFilled = false;
    this.scripted = false;
  }
}
