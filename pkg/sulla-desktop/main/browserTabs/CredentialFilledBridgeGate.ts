// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { type AgentJavaScriptDecision, CREDENTIAL_SCREENSHOT_REFUSAL, CredentialFilledDocumentGuard } from './CredentialFilledDocumentGuard';
import { CredentialFilledPageView } from './CredentialFilledPageView';

import type { WebContents } from 'electron';

/** Credential-sensitive page-world reads, agent eval, and isolated views for one guest. */
export class CredentialFilledBridgeGate {
  constructor(private readonly wc: WebContents,
    private readonly credentialPage = new CredentialFilledPageView(wc),
    private readonly credentialGuard = CredentialFilledDocumentGuard.forWebContents(wc)) {}

  async readDocumentContent(read: () => Promise<unknown>): Promise<unknown> {
    if (this.isCredentialContentRestricted()) return undefined;
    const stamp = this.contentReadStamp();
    const result = await read();
    return this.isCredentialContentRestricted() || this.contentReadStamp() !== stamp ? undefined : result;
  }

  contentReadStamp(): string {
    return `${ this.credentialGuard.getFillEpoch() }:${ this.credentialGuard.getDocumentGeneration() }`;
  }

  async releasedText(): Promise<string> {
    const text = await this.readDocumentContent(() => this.credentialPage.releasedText());
    return this.isCredentialContentRestricted() ? this.reducedMarkdown() : String(text ?? '');
  }

  isCredentialFillTainted(): boolean {
    return this.credentialGuard.isCredentialFillTainted();
  }

  isCredentialContentRestricted(): boolean {
    return this.credentialGuard.isCredentialContentRestricted();
  }

  getCredentialFilledProjection(): { title: string; url: string } | null {
    return this.credentialGuard.getCredentialFilledProjection();
  }

  isCredentialFilledDocument(): boolean {
    return this.credentialGuard.isCredentialFilledDocument();
  }

  markCredentialFilledDocument(): void {
    this.credentialGuard.markCredentialFilled();
  }

  isScriptedDocument(): boolean {
    return this.credentialGuard.isScriptedDocument();
  }

  /**
   * Like execInPage() but PROPAGATES rejections instead of mapping them to
   * undefined. eval_js uses this so compile errors, mid-exec navigations,
   * and unserializable results surface as real errors — the swallowing
   * exec() made all of them come back as a silent `Result: undefined`
   * with success=true, which the model can't distinguish from a legitimate
   * undefined return.
   */
  async execInPageStrict(code: string): Promise<unknown> {
    if (this.isCredentialFillTainted()) throw new Error('credential_filled');
    if (!this.credentialGuard.isScriptedDocument()) throw new Error('page_document_changed');
    const generation = this.credentialGuard.getDocumentGeneration();
    const assertCurrent = () => {
      if (this.isCredentialFillTainted()) throw new Error('credential_filled');
      if (generation !== this.credentialGuard.getDocumentGeneration()) throw new Error('page_document_changed');
    };
    const result = await this.wc.executeJavaScript(code, true).catch((error: unknown) => {
      assertCurrent();
      throw error;
    });
    assertCurrent();
    return result;
  }

  /**
   * Gate the user-authored eval_js path. The page-side probe returns only a
   * boolean; arbitrary code is never run on a vault-filled or populated
   * password form, and a successful eval permanently marks this document
   * unsafe for vault autofill until its next cross-document navigation.
   */
  async authorizeAgentJavaScript(exec: (code: string) => Promise<unknown>): Promise<AgentJavaScriptDecision> {
    if (this.isCredentialFillTainted()) return 'credential_filled';
    const generation = this.credentialGuard.getDocumentGeneration();

    let hasFilledPasswordField: boolean | null = null;
    try {
      const probe = await exec(`(function() {
        var fields = document.querySelectorAll('input');
        for (var i = 0; i < fields.length; i++) {
          var field = fields[i];
          var type = String(field.type || field.getAttribute('type') || 'text').toLowerCase();
          if ((type === 'password' || field.hasAttribute('data-sulla-password-field')) && String(field.value || '').length > 0) return true;
        }
        return false;
      })()`);
      if (typeof probe === 'boolean') hasFilledPasswordField = probe;
    } catch { /* fail closed below */ }

    if (generation !== this.credentialGuard.getDocumentGeneration()) hasFilledPasswordField = null;
    return this.credentialGuard.authorizeAgentJavaScript(hasFilledPasswordField);
  }

  async getDehydratedSnapshot(execInPage: (code: string) => Promise<unknown>, maxTokens?: number): Promise<{ tree?: string; stats?: Record<string, unknown> } | null> {
    const options = maxTokens === undefined ? {} : { maxTokens };
    const result = this.isCredentialFillTainted() ? null : await this.readDocumentContent(() => execInPage(
      `window.__sulla ? window.__sulla.dehydrate(${ JSON.stringify(options) }) : null`,
    ));
    if (!this.isCredentialFillTainted()) {
      return result && typeof result === 'object' && !Array.isArray(result)
        ? result as { tree?: string; stats?: Record<string, unknown> }
        : null;
    }

    const stamp = this.contentReadStamp();
    const controls = await this.credentialPage.controls();
    const lines: string[] = [];
    let tokens = 0;
    for (const { kind, handle, label } of controls) {
      const line = handle ? `${ kind } ${ handle } "${ label }"` : `${ kind } ${ label }`;
      const cost = Math.ceil(line.length / 4);
      if (maxTokens !== undefined && tokens + cost > maxTokens) break;
      tokens += cost;
      lines.push(line);
    }
    const text = this.isCredentialContentRestricted() ? '' : await this.releasedText();
    if (this.contentReadStamp() !== stamp) return null;
    if (text) lines.push(text.slice(0, maxTokens === undefined ? 100_000 : Math.max(0, maxTokens - tokens) * 4));
    tokens = Math.ceil(lines.join('\n').length / 4);
    return { tree: lines.join('\n'), stats: { tokens, interactiveCount: lines.length, textNodes: 0, depth: 0 } };
  }

  reducedMarkdown(scrollDirection?: 'up' | 'down'): Promise<string> {
    return this.credentialPage.markdown(scrollDirection);
  }

  clickReducedControl(handle: string): Promise<boolean> {
    return this.credentialPage.click(handle);
  }

  assertFormValuesAvailable(): void {
    if (this.isCredentialFillTainted()) {
      throw new Error('Form values are unavailable on a vault-filled page.');
    }
  }

  assertScreenshotAvailable(): void {
    if (this.isCredentialFillTainted()) throw new Error(CREDENTIAL_SCREENSHOT_REFUSAL);
  }
}
