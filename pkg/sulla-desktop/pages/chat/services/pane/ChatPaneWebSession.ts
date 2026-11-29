// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatPaneAddress } from './ChatPaneAddress';
import type { ChatPaneTimers } from './ChatPaneFileWatcher';

export interface ChatPaneWebState {
  /** What the address bar shows (credential-free). */
  address:      string;
  status:       'loading' | 'ready' | 'error';
  error:        string;
  canGoBack:    boolean;
  canGoForward: boolean;
  /** ISO time the page last finished loading. */
  loadedAt:     string | null;
}

/** Console marker the wrapper document logs each time its page frame loads. */
export const CHAT_PANE_WEB_FRAME_LOADED = 'sulla-pane:frame-load';

/**
 * Builds the isolated web document and tracks navigation for the pane's web body.
 *
 * The page runs in the same partition and policy as inline HTML previews
 * (sandboxed webview, no Node, private network blocked, no downloads, popups
 * only after a gesture). That policy only admits data: guests, so the page is
 * hosted in a sandboxed iframe (no allow-popups/top-navigation/downloads)
 * inside a fixed data: wrapper.
 */
export class ChatPaneWebSession {
  static readonly LOAD_TIMEOUT_MS = 15_000;
  static readonly PRIVATE_MESSAGE = 'This address is blocked in the pane (private or local network).';

  readonly initialUrl: string;
  private state: ChatPaneWebState;
  private awaitingFrameCommit = true;
  private loadTimer: unknown = null;
  private readonly listeners = new Set<(state: ChatPaneWebState) => void>();

  constructor(
    initialUrl: string,
    private readonly timers: ChatPaneTimers,
    private readonly address: ChatPaneAddress = new ChatPaneAddress(),
    private readonly now: () => Date = () => new Date(),
  ) {
    const normalized = this.address.normalize(initialUrl);
    const blocked = normalized !== null && this.address.isObviouslyPrivate(normalized);
    this.initialUrl = normalized && !blocked ? normalized : '';
    this.state = {
      address: normalized ?? '', status: this.initialUrl ? 'loading' : 'error',
      error: blocked ? ChatPaneWebSession.PRIVATE_MESSAGE : this.initialUrl ? '' : 'This web address can’t be shown. Only public http and https pages open in the pane.',
      canGoBack: false, canGoForward: false, loadedAt: null,
    };
    if (this.initialUrl) this.armTimeout();
  }

  snapshot(): ChatPaneWebState { return { ...this.state } }

  subscribe(listener: (state: ChatPaneWebState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener) };
  }

  /** The data: wrapper for the webview `src`; built once per mount. */
  wrapperDataUrl(): string {
    const src = this.escapeAttribute(this.initialUrl || 'about:blank');
    const html = '<!doctype html><html><head><meta charset="utf-8">'
      + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; frame-src http: https:; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">'
      + '<style>html,body{margin:0;height:100%;background:#fff}iframe{display:block;width:100%;height:100%;border:0}</style></head><body>'
      + `<iframe id="page" src="${ src }" sandbox="allow-scripts allow-same-origin allow-forms" referrerpolicy="no-referrer" allow=""></iframe>`
      + `<script>document.getElementById('page').addEventListener('load',function(){console.log('${ CHAT_PANE_WEB_FRAME_LOADED }')})</script>`
      + '</body></html>';
    return `data:text/html;charset=utf-8,${ encodeURIComponent(html) }`;
  }

  /**
   * Validates an address-bar entry. Returns the script that points the page
   * frame at it, or null (with an error state) when the address isn't allowed.
   */
  navigate(input: string): string | null {
    const normalized = this.address.normalize(input);
    if (!normalized) {
      this.update({ status: 'error', error: 'Only public http and https addresses open in the pane.' });
      return null;
    }
    if (this.address.isObviouslyPrivate(normalized)) {
      this.update({ address: normalized, status: 'error', error: ChatPaneWebSession.PRIVATE_MESSAGE });
      return null;
    }
    this.awaitingFrameCommit = true;
    this.update({ address: normalized, status: 'loading', error: '' });
    this.armTimeout();
    return `document.getElementById('page').src = ${ JSON.stringify(normalized) };`;
  }

  /** Reload re-points the frame at the current address (the frame is cross-origin to the wrapper). */
  reload(): string | null {
    return this.navigate(this.state.address || this.initialUrl);
  }

  /** Back/forward are driven by the webview's joint session history. */
  historyChanged(canGoBack: boolean, canGoForward: boolean): void {
    if (canGoBack === this.state.canGoBack && canGoForward === this.state.canGoForward) return;
    this.update({ canGoBack, canGoForward });
  }

  /** `did-frame-navigate`: the first sub-frame commit after a navigation request is the page frame. */
  frameNavigated(url: string, isMainFrame: boolean): void {
    if (isMainFrame || !this.awaitingFrameCommit) return;
    const normalized = this.address.normalize(url);
    if (!normalized) return;
    this.awaitingFrameCommit = false;
    if (this.state.status !== 'loading') this.armTimeout();
    this.update({ address: normalized, status: 'loading', error: '' });
  }

  /** The wrapper reported its page frame loaded. A later in-frame navigation commits first again. */
  frameLoaded(): void {
    this.clearTimeout();
    this.awaitingFrameCommit = true;
    if (this.state.status === 'error') return;
    this.update({ status: 'ready', error: '', loadedAt: this.now().toISOString() });
  }

  /** `did-fail-load`; aborted loads (-3) are not failures. */
  loadFailed(errorCode: number, validatedUrl: string, isMainFrame: boolean): void {
    if (errorCode === -3) return;
    if (!isMainFrame && !this.isPageUrl(validatedUrl)) return;
    this.clearTimeout();
    this.update({ status: 'error', error: this.describeFailure(errorCode) });
  }

  guestGone(): void {
    this.clearTimeout();
    this.update({ status: 'error', error: 'The page stopped unexpectedly. Reload to try again.' });
  }

  dispose(): void {
    this.clearTimeout();
    this.listeners.clear();
  }

  private isPageUrl(url: string): boolean {
    const normalized = this.address.normalize(url);
    if (!normalized) return false;
    return normalized === this.state.address || normalized === this.initialUrl;
  }

  private describeFailure(code: number): string {
    if (code === -27) return 'This site doesn’t allow being shown inside another app. Open it in a tab instead.';
    if (code === -20) return ChatPaneWebSession.PRIVATE_MESSAGE;
    if (code === -105 || code === -137) return 'This site couldn’t be found. Check the address.';
    if (code === -106) return 'You’re offline. Reload when you’re connected.';
    return 'This page couldn’t load. Reload to try again, or open it in a tab.';
  }

  private armTimeout(): void {
    this.clearTimeout();
    this.loadTimer = this.timers.setTimeout(() => {
      this.loadTimer = null;
      if (this.state.status === 'loading') this.update({ status: 'error', error: 'This page took too long to load. Reload to try again, or open it in a tab.' });
    }, ChatPaneWebSession.LOAD_TIMEOUT_MS);
  }

  private clearTimeout(): void {
    if (this.loadTimer !== null) this.timers.clearTimeout(this.loadTimer);
    this.loadTimer = null;
  }

  private update(patch: Partial<ChatPaneWebState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener(this.snapshot());
  }

  private escapeAttribute(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}
