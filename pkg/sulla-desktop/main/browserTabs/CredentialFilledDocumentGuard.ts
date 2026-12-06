// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';

const GUARD_KEY = Symbol('sulla.credentialFilledDocumentGuard');

export const CREDENTIAL_SCREENSHOT_REFUSAL = 'Screenshots are unavailable on a vault-filled tab.';

export type AgentJavaScriptDecision = 'allowed' | 'credential_filled' | 'password_field_filled' | 'inspection_failed';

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
  private readonly fillListeners = new Set<() => void>();
  private openerGuard?: CredentialFilledDocumentGuard;
  private scripted = false;
  private documentGeneration = 0;
  private readonly eventTarget: {
    on?: (event: string, listener: () => void) => unknown;
    removeListener?: (event: string, listener: () => void) => unknown;
  };

  private readonly onNavigate = (): void => {
    if (this.isCredentialFillTainted()) this.noteCurrentCookieOrigin();
    this.clearForNewDocument();
  };
  private readonly onDestroyed = (): void => {
    this.clearForNewDocument();
    this.eventTarget.removeListener?.('did-navigate', this.onNavigate);
    this.eventTarget.removeListener?.('destroyed', this.onDestroyed);
  };

  private constructor(private readonly webContents: WebContents) {
    this.eventTarget = webContents as unknown as CredentialFilledDocumentGuard['eventTarget'];
    this.eventTarget.on?.('did-navigate', this.onNavigate);
    this.eventTarget.on?.('destroyed', this.onDestroyed);
  }

  static forWebContents(webContents: WebContents): CredentialFilledDocumentGuard {
    const holder = webContents as WebContents & { [GUARD_KEY]?: CredentialFilledDocumentGuard };
    const existing = holder[GUARD_KEY];
    if (existing) return existing;

    const guard = new CredentialFilledDocumentGuard(webContents);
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
    try {
      const current = new URL(this.webContents.getURL());
      if (current.protocol === 'http:' || current.protocol === 'https:') url = current.origin;
    } catch { /* No usable origin. */ }
    return { title: 'Credential-filled page', url };
  }

  /** A popup can still receive page-controlled detail if its opener fills later. */
  inheritCredentialTaintFrom(opener: CredentialFilledDocumentGuard): void {
    this.openerGuard = opener;
    if (opener.isCredentialFillTainted()) {
      this.credentialFillTaint = true;
      this.noteCurrentCookieOrigin();
    }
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

  markCredentialFilled(): void {
    CredentialFilledDocumentGuard.fillRevision++;
    this.credentialFilled = true;
    this.credentialFillTaint = true;
    this.noteCurrentCookieOrigin();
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
