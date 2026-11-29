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

/**
 * What the web body must do to its guest:
 * - `load`: point the existing guest at a new address,
 * - `reload`: reload the page the guest is showing,
 * - `remount`: the guest is gone; create a fresh one starting at `url`.
 */
export type ChatPaneWebCommand =
  | { type: 'load'; url: string }
  | { type: 'reload' }
  | { type: 'remount'; url: string };

type ErrorCause = 'none' | 'address' | 'load' | 'timeout' | 'gone';

/**
 * Tracks navigation for the pane's web body.
 *
 * The page is the pane's own top-level `<webview>` guest in the dedicated
 * `sulla-chat-pane-web` partition (sandboxed, no Node, private network blocked,
 * no downloads, popups only after a gesture and only as in-app tabs; see
 * main/InlineHtmlPreviewSessionPolicy). Because the page is the guest's main
 * frame, only main-frame events move the address bar or the status: nested
 * iframes navigating inside the page never do.
 *
 * The guest always exists. When the first address is refused it starts on
 * about:blank, so a valid address typed afterwards loads into it.
 */
export class ChatPaneWebSession {
  static readonly LOAD_TIMEOUT_MS = 15_000;
  static readonly BLANK = 'about:blank';
  static readonly PRIVATE_MESSAGE = 'This address is blocked in the pane (private or local network).';
  static readonly INVALID_MESSAGE = 'Only public http and https addresses open in the pane.';

  /** The first address the guest loads, or '' when it was refused. */
  readonly initialUrl: string;
  private state: ChatPaneWebState;
  private errorCause: ErrorCause = 'none';
  /** The page the guest's main frame last committed (credential-free), '' for none. */
  private committedUrl = '';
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
    this.state = { address: normalized ?? '', status: 'loading', error: '', canGoBack: false, canGoForward: false, loadedAt: null };
    if (this.initialUrl) this.armTimeout();
    else this.fail('address', blocked ? ChatPaneWebSession.PRIVATE_MESSAGE : 'This web address can’t be shown. Only public http and https pages open in the pane.');
  }

  /** The guest's starting `src`: the page, or a blank document the user can navigate from. */
  initialSource(): string {
    return this.initialUrl || ChatPaneWebSession.BLANK;
  }

  snapshot(): ChatPaneWebState { return { ...this.state } }

  subscribe(listener: (state: ChatPaneWebState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener) };
  }

  /** Validates an address-bar entry; returns the guest command, or null (with an error state) when refused. */
  navigate(input: string): ChatPaneWebCommand | null {
    const normalized = this.address.normalize(input);
    if (!normalized) {
      this.fail('address', ChatPaneWebSession.INVALID_MESSAGE);
      return null;
    }
    if (this.address.isObviouslyPrivate(normalized)) {
      this.fail('address', ChatPaneWebSession.PRIVATE_MESSAGE, normalized);
      return null;
    }
    const replaceGuest = this.errorCause === 'gone';
    this.startLoading(normalized);
    return replaceGuest ? { type: 'remount', url: normalized } : { type: 'load', url: normalized };
  }

  /** Reload: the guest reloads its page; a refused or never-loaded address is re-validated and loaded. */
  reload(): ChatPaneWebCommand | null {
    const target = this.state.address || this.initialUrl;
    if (this.errorCause === 'gone') return this.navigate(target);
    if (this.committedUrl && this.committedUrl === target) {
      this.startLoading(target);
      return { type: 'reload' };
    }
    return this.navigate(target);
  }

  /** Back/forward are driven by the guest's own session history. */
  historyChanged(canGoBack: boolean, canGoForward: boolean): void {
    if (canGoBack === this.state.canGoBack && canGoForward === this.state.canGoForward) return;
    this.update({ canGoBack, canGoForward });
  }

  /** `did-start-navigation`: a new main-frame document (link click, redirect, back/forward) is loading. */
  navigationStarted(url: string, isMainFrame: boolean, isInPlace: boolean): void {
    if (!isMainFrame || isInPlace) return;
    const normalized = this.address.normalize(url);
    if (!normalized) return;
    this.startLoading(normalized);
  }

  /** `did-navigate` (main frame only): the page at `url` committed. */
  navigated(url: string): void {
    const normalized = this.address.normalize(url);
    if (!normalized) return;
    this.committedUrl = normalized;
    if (normalized !== this.state.address) this.update({ address: normalized });
  }

  /** `did-navigate-in-page`: hash/pushState changes; only the page's own frame moves the address. */
  navigatedInPage(url: string, isMainFrame: boolean): void {
    if (!isMainFrame) return;
    this.navigated(url);
  }

  /** `did-finish-load` (main frame only). A late finish also clears a load timeout. */
  loadFinished(): void {
    if (!this.committedUrl) return; // the blank starting document
    if (this.state.status === 'error' && this.errorCause !== 'timeout') return;
    this.clearTimeout();
    this.errorCause = 'none';
    this.update({ status: 'ready', error: '', loadedAt: this.now().toISOString() });
  }

  /** `did-fail-load`; only the page's own (main) frame fails the pane, and aborted loads (-3) are not failures. */
  loadFailed(errorCode: number, validatedUrl: string, isMainFrame: boolean): void {
    if (errorCode === -3 || !isMainFrame) return;
    const normalized = this.address.normalize(validatedUrl);
    this.fail('load', this.describeFailure(errorCode), normalized ?? undefined);
  }

  guestGone(): void {
    this.committedUrl = '';
    this.fail('gone', 'The page stopped unexpectedly. Reload to try again.');
  }

  dispose(): void {
    this.clearTimeout();
    this.listeners.clear();
  }

  private startLoading(normalized: string): void {
    this.armTimeout();
    this.errorCause = 'none';
    this.update({ address: normalized, status: 'loading', error: '' });
  }

  private fail(cause: ErrorCause, message: string, address?: string): void {
    this.clearTimeout();
    this.errorCause = cause;
    this.update({ ...(address ? { address } : {}), status: 'error', error: message });
  }

  private describeFailure(code: number): string {
    if (code === -20) return ChatPaneWebSession.PRIVATE_MESSAGE;
    if (code === -105 || code === -137) return 'This site couldn’t be found. Check the address.';
    if (code === -106) return 'You’re offline. Reload when you’re connected.';
    return 'This page couldn’t load. Reload to try again, or open it in a tab.';
  }

  private armTimeout(): void {
    this.clearTimeout();
    this.loadTimer = this.timers.setTimeout(() => {
      this.loadTimer = null;
      if (this.state.status === 'loading') this.fail('timeout', 'This page took too long to load. Reload to try again, or open it in a tab.');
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
}
