// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// GuestBridge.ts — Thin main-process wrapper around a tab's WebContents.
//
// The guest preload (browserTabPreload.ts → GuestBridgePreload) installs
// `window.sullaBridge` at document-start on every page load. That global
// exposes DOM helpers (click, setValue, getActionableMarkdown, etc.).
//
// This class is a typed shim: each method becomes one `executeJavaScript`
// round-trip. There is no state machine, no readiness probe, no IPC hop.
// If the page's `window.sullaBridge` is missing (a rare edge case — e.g.
// the page wiped globals, which we haven't seen happen), the call returns
// undefined and the tool decides what to do.
//
// CDP-based methods (screenshot, trusted mouse/keyboard events) use
// `webContents` APIs directly — no guest-side code needed.

import type { AgentScreenshotCapture, BeginCapture, CaptureOptions, CaptureOverlays } from './AgentScreenshotCapture';
import { CredentialFilledBridgeGate } from './CredentialFilledBridgeGate';
import { markSyntheticInput } from './syntheticInput';

import type { WebContents } from 'electron';

function jsArg(value: unknown): string {
  return JSON.stringify(value);
}

export class GuestBridge {
  constructor(private readonly wc: WebContents, public readonly assetId: string,
    private readonly screenshots: AgentScreenshotCapture, private readonly beginCapture: BeginCapture,
    private readonly credentialGate = new CredentialFilledBridgeGate(wc)) {}

  /** Raw JS eval in the guest page. Used by execInPage tool + internal helpers. */
  async exec(code: string): Promise<unknown> {
    try {
      return await this.wc.executeJavaScript(code, true);
    } catch {
      return undefined;
    }
  }

  private call(method: string, ...args: unknown[]): Promise<unknown> {
    const argList = args.map(jsArg).join(',');
    return this.exec(`window.sullaBridge && window.sullaBridge.${ method }(${ argList })`);
  }

  private readPageWorld(method: string, ...args: unknown[]): Promise<unknown> {
    return this.credentialGate.readDocumentContent(() => this.call(method, ...args));
  }

  contentReadStamp(): string {
    return this.credentialGate.contentReadStamp();
  }

  getRestrictedMarkdown(): Promise<string> {
    return this.credentialGate.reducedMarkdown();
  }

  isCredentialFillTainted(): boolean {
    return this.credentialGate.isCredentialFillTainted();
  }

  isCredentialContentRestricted(): boolean {
    return this.credentialGate.isCredentialContentRestricted();
  }

  getCredentialFilledProjection(): { title: string; url: string } | null {
    return this.credentialGate.getCredentialFilledProjection();
  }

  async getPageTitle(): Promise<string> {
    const title = await this.readPageWorld('getPageTitle');
    return this.getCredentialFilledProjection()?.title ?? String(title || '');
  }

  async getPageUrl(): Promise<string> {
    const url = await this.readPageWorld('getPageUrl');
    return this.getCredentialFilledProjection()?.url ?? String(url || '');
  }

  async getPageHtml(): Promise<string> {
    if (this.isCredentialFillTainted()) {
      const reduced = await this.credentialGate.reducedMarkdown();
      // All labels and handles are from a fixed vocabulary in the isolated view.
      return '<pre>' + reduced + '</pre>';
    }
    return String((await this.readPageWorld('getPageHtml')) || '');
  }

  execInPage(code: string): Promise<unknown> {
    if (this.isCredentialFillTainted()) return Promise.resolve(undefined);
    return this.credentialGate.readDocumentContent(() => this.exec(code));
  }

  execInPageStrict(code: string): Promise<unknown> {
    return this.credentialGate.execInPageStrict(code);
  }

  authorizeAgentJavaScript(): Promise<'allowed' | 'credential_filled' | 'password_field_filled' | 'inspection_failed'> {
    return this.credentialGate.authorizeAgentJavaScript(code => this.exec(code));
  }

  isCredentialFilledDocument(): boolean {
    return this.credentialGate.isCredentialFilledDocument();
  }

  markCredentialFilledDocument(): void {
    this.credentialGate.markCredentialFilledDocument();
  }

  isScriptedDocument(): boolean {
    return this.credentialGate.isScriptedDocument();
  }

  // ── Guest bridge methods (DOM helpers from window.sullaBridge) ────
  async getActionableMarkdown(): Promise<string> {
    if (this.isCredentialFillTainted()) {
      const stamp = this.contentReadStamp();
      const controls = await this.credentialGate.reducedMarkdown();
      const text = this.isCredentialContentRestricted() ? '' : await this.credentialGate.releasedText();
      if (this.contentReadStamp() !== stamp) return this.credentialGate.reducedMarkdown();
      return [controls, text].filter(Boolean).join('\n\n');
    }
    return String((await this.readPageWorld('getActionableMarkdown')) || '');
  }

  getDehydratedSnapshot(maxTokens?: number): Promise<{ tree?: string; stats?: Record<string, unknown> } | null> {
    return this.credentialGate.getDehydratedSnapshot(code => this.exec(code), maxTokens);
  }

  async getPageText(): Promise<string> {
    if (this.isCredentialContentRestricted()) return this.credentialGate.reducedMarkdown();
    if (this.isCredentialFillTainted()) return this.credentialGate.releasedText();
    return String((await this.readPageWorld('getPageText')) || '');
  }

  async click(handle: string): Promise<boolean> {
    return this.isCredentialFillTainted()
      ? this.credentialGate.clickReducedControl(handle)
      : !!(await this.readPageWorld('click', handle));
  }

  async setValue(handle: string, value: string): Promise<boolean> {
    return !!(await this.readPageWorld('setValue', handle, value));
  }

  async getFormValues(): Promise<Record<string, string>> {
    const result = await this.readPageWorld('getFormValues', false);
    this.credentialGate.assertFormValuesAvailable();
    return (result && typeof result === 'object' && !Array.isArray(result))
      ? result as Record<string, string>
      : {};
  }

  async scrollTo(selector: string): Promise<boolean> {
    return !!(await this.readPageWorld('scrollTo', selector));
  }

  async waitForSelector(selector: string, timeoutMs = 5000): Promise<boolean> {
    // waitForSelector polls inside the guest; the guest owns the timeout.
    return !!(await this.readPageWorld('waitForSelector', selector, timeoutMs));
  }

  async getReaderContent(maxChars?: number): Promise<{
    title: string; url: string; content: string; contentLength: number; truncated: boolean;
  } | null> {
    if (this.isCredentialFillTainted()) {
      const reduced = await this.getPageText();
      const content = reduced.slice(0, maxChars);
      const page = this.getCredentialFilledProjection();
      return page && { ...page, content, contentLength: reduced.length, truncated: content.length < reduced.length };
    }
    const result = await this.readPageWorld('getReaderContent', maxChars ?? null);
    if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
    const r = result as Record<string, unknown>;
    const projection = this.getCredentialFilledProjection();
    return {
      title:         projection?.title ?? String(r.title || ''),
      url:           projection?.url ?? String(r.url || ''),
      content:       String(r.content || ''),
      contentLength: Number(r.contentLength) || 0,
      truncated:     r.truncated === true,
    };
  }

  async getScrollInfo(): Promise<{
    scrollY: number; scrollHeight: number; viewportHeight: number; percent: number;
    atTop: boolean; atBottom: boolean; moreBelow: boolean; moreAbove: boolean;
  }> {
    const result = await this.readPageWorld('getScrollInfo');
    const r = (result && typeof result === 'object') ? result as Record<string, unknown> : {};
    return {
      scrollY:        Number(r.scrollY) || 0,
      scrollHeight:   Number(r.scrollHeight) || 0,
      viewportHeight: Number(r.viewportHeight) || 0,
      percent:        Number(r.percent) || 0,
      atTop:          r.atTop === true,
      atBottom:       r.atBottom === true,
      moreBelow:      r.moreBelow === true,
      moreAbove:      r.moreAbove === true,
    };
  }

  async scrollAndCapture(direction: 'up' | 'down' = 'down'): Promise<{
    newContent: string; scrollInfo: Record<string, unknown>; noNewContent: boolean;
  }> {
    if (this.isCredentialFillTainted()) {
      const stamp = this.contentReadStamp();
      const controls = await this.credentialGate.reducedMarkdown(direction);
      const text = this.isCredentialContentRestricted() ? '' : await this.credentialGate.releasedText();
      const newContent = this.contentReadStamp() === stamp ? [controls, text].filter(Boolean).join('\n\n') : '';
      return { newContent, scrollInfo: {}, noNewContent: !newContent };
    }
    const result = await this.readPageWorld('scrollAndCapture', direction);
    const r = (result && typeof result === 'object') ? result as Record<string, unknown> : {};
    return {
      newContent:   String(r.newContent || ''),
      scrollInfo:   (r.scrollInfo && typeof r.scrollInfo === 'object') ? r.scrollInfo as Record<string, unknown> : {},
      noNewContent: r.noNewContent === true,
    };
  }

  async scrollToTop(): Promise<Record<string, unknown>> {
    const result = await this.readPageWorld('scrollToTop');
    return (result && typeof result === 'object') ? result as Record<string, unknown> : {};
  }

  async searchInPage(query: string): Promise<{ matches: { index: number; context: string }[]; total: number; query: string }> {
    if (this.isCredentialFillTainted()) {
      const reduced = await this.getPageText();
      const matches = reduced.split('\n').flatMap((context) => {
        const index = query ? context.toLowerCase().indexOf(query.toLowerCase()) : -1;
        return index >= 0 ? [{ index, context }] : [];
      });
      return { matches, total: matches.length, query };
    }
    const result = await this.readPageWorld('searchInPage', query);
    const r = (result && typeof result === 'object') ? result as Record<string, unknown> : {};
    return {
      matches: Array.isArray(r.matches) ? r.matches as { index: number; context: string }[] : [],
      total:   Number(r.total) || 0,
      query:   String(r.query || query),
    };
  }

  async annotateElements(): Promise<{ index: number; label: string; x: number; y: number; width: number; height: number }[]> {
    const result = await this.credentialGate.readDocumentContent(() => this.exec(`
      (function() {
        document.querySelectorAll('[data-sulla-annotation]').forEach(el => el.remove());
        const interactive = document.querySelectorAll('a, button, input, textarea, select, [role="button"], [tabindex], [onclick]');
        const results = [];
        let index = 1;
        for (const el of interactive) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (rect.top > window.innerHeight || rect.bottom < 0) continue;
          const label = el.textContent?.trim().slice(0, 30) || el.getAttribute('aria-label') || el.tagName.toLowerCase();
          results.push({ index, label, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), width: Math.round(rect.width), height: Math.round(rect.height) });
          index++;
          if (index > 50) break;
        }
        return results;
      })()
    `));
    return Array.isArray(result) ? result as any[] : [];
  }

  async removeAnnotations(): Promise<void> {
    await this.exec(`document.querySelectorAll('[data-sulla-grid],[data-sulla-annotation]').forEach(el => el.remove())`);
  }

  // ── Screenshot capture (Chrome DevTools Protocol) ────────────────
  async captureScreenshot(options: CaptureOptions = {}, overlays?: CaptureOverlays) {
    const assertUntainted = () => this.credentialGate.assertScreenshotAvailable();
    assertUntainted();
    const screenshot = await this.captureWithFieldRedaction(options, overlays, assertUntainted).catch((error: unknown) => {
      assertUntainted();
      throw error;
    });
    // Redaction cleanup also awaits the renderer; don't publish until it returned.
    assertUntainted();
    return screenshot;
  }

  private async captureWithFieldRedaction(options: CaptureOptions, overlays: CaptureOverlays | undefined, authorize: () => void) {
    const cssSelector = 'input[type="password"], input[data-sulla-password-field]';
    const result = await this.exec(`(function() {
      if (!document.documentElement) return false;
      var style = document.createElement('style');
      style.setAttribute('data-sulla-field-redaction', '1');
      style.textContent = ${ JSON.stringify(`${ cssSelector } { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }`) };
      (document.head || document.documentElement).appendChild(style);
      return true;
    })()`);
    try {
      authorize();
      if (result !== true) throw new Error('Browser screenshot field redaction is unavailable.');
      return await this.screenshots.capture(this.wc, this.beginCapture, options, overlays);
    } finally {
      if (result === true) {
        await this.exec("document.querySelectorAll('[data-sulla-field-redaction]').forEach(el => el.remove())");
      }
    }
  }

  /** Agent input — stamped so the tab doesn't mistake it for the human. */
  private sendInput(event: Parameters<WebContents['sendInputEvent']>[0]): void {
    markSyntheticInput(this.wc);
    this.wc.sendInputEvent(event);
  }

  async moveMouse(x: number, y: number): Promise<boolean> {
    try {
      this.sendInput({ type: 'mouseMove', x, y } as any);
      return true;
    } catch {
      return false;
    }
  }

  async clickAtCoordinate(x: number, y: number, options: { button?: 'left' | 'right' | 'middle'; clickCount?: number } = {}): Promise<boolean> {
    try {
      const button = options.button ?? 'left';
      const clickCount = options.clickCount ?? 1;
      this.sendInput({ type: 'mouseDown', x, y, button, clickCount } as any);
      this.sendInput({ type: 'mouseUp', x, y, button, clickCount } as any);
      return true;
    } catch {
      return false;
    }
  }

  async dragFromTo(fromX: number, fromY: number, toX: number, toY: number): Promise<boolean> {
    try {
      this.sendInput({ type: 'mouseDown', x: fromX, y: fromY, button: 'left' } as any);
      const steps = 10;
      for (let i = 1; i <= steps; i++) {
        const mx = fromX + (toX - fromX) * (i / steps);
        const my = fromY + (toY - fromY) * (i / steps);
        this.sendInput({ type: 'mouseMove', x: mx, y: my, button: 'left' } as any);
      }
      this.sendInput({ type: 'mouseUp', x: toX, y: toY, button: 'left' } as any);
      return true;
    } catch {
      return false;
    }
  }

  async scrollAtCoordinate(_x: number, _y: number, deltaX: number, deltaY: number): Promise<boolean> {
    await this.exec(`window.scrollBy(${ deltaX }, ${ deltaY })`);
    return true;
  }

  async typeText(text: string): Promise<boolean> {
    try {
      for (const ch of text) {
        this.sendInput({ type: 'keyDown', keyCode: ch } as any);
        this.sendInput({ type: 'char', keyCode: ch } as any);
        this.sendInput({ type: 'keyUp', keyCode: ch } as any);
      }
      return true;
    } catch {
      return false;
    }
  }

  async pressKey(key: string, handle?: string): Promise<boolean> {
    if (handle) {
      await this.call('focusElement', handle);
    }
    try {
      this.sendInput({ type: 'keyDown', keyCode: key } as any);
      if (key.length === 1 || key === 'Enter' || key === 'Space' || key === 'Tab') {
        this.sendInput({ type: 'char', keyCode: key } as any);
      }
      this.sendInput({ type: 'keyUp', keyCode: key } as any);
      return true;
    } catch {
      return !!(await this.call('pressKey', key, handle));
    }
  }
}
