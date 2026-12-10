// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';

import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';

const CONTEXT_KEY = Symbol('sulla.websiteLoginOutcomeContext');

export interface WebsiteLoginOutcomeContext {
  origin: string;
  fields: { username: boolean; password: boolean };
  documentGeneration: number;
  fillEpoch: number;
}

/** Stores only the context needed by vault/login_outcome; it does not restrict any browser surface. */
export class WebsiteLoginOutcomeContextStore {
  private documentGeneration = 0;
  private fillEpoch = 0;
  private loginOutcomeContext: WebsiteLoginOutcomeContext | undefined;
  private loginOutcomeRead: { result: Promise<unknown>; settled: Promise<void> } | undefined;
  private committedOrigin: string | null = null;
  private readonly eventTarget: {
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  };

  private readonly onNavigate = (_event: unknown, url: unknown): void => {
    this.documentGeneration++;
    this.committedOrigin = this.websiteLoginMetadata.concreteOriginFrom(url);
  };

  private readonly onDestroyed = (): void => {
    this.loginOutcomeContext = undefined;
    this.eventTarget.removeListener?.('did-navigate', this.onNavigate);
    this.eventTarget.removeListener?.('destroyed', this.onDestroyed);
  };

  private constructor(
    private readonly webContents: WebContents,
    private readonly websiteLoginMetadata: WebsiteLoginMetadata,
  ) {
    this.eventTarget = webContents as unknown as WebsiteLoginOutcomeContextStore['eventTarget'];
    this.eventTarget.on?.('did-navigate', this.onNavigate);
    this.eventTarget.on?.('destroyed', this.onDestroyed);
    try { this.committedOrigin = websiteLoginMetadata.concreteOriginFrom(webContents.getURL()); } catch { /* No live document. */ }
  }

  static forWebContents(
    webContents: WebContents,
    websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
  ): WebsiteLoginOutcomeContextStore {
    const holder = webContents as WebContents & { [CONTEXT_KEY]?: WebsiteLoginOutcomeContextStore };
    const existing = holder[CONTEXT_KEY];
    if (existing) return existing;

    const store = new WebsiteLoginOutcomeContextStore(webContents, websiteLoginMetadata);
    Object.defineProperty(holder, CONTEXT_KEY, { configurable: false, enumerable: false, value: store });
    return store;
  }

  getDocumentGeneration(): number {
    return this.documentGeneration;
  }

  getFillEpoch(): number {
    return this.fillEpoch;
  }

  beginFill(): number {
    this.fillEpoch++;
    this.loginOutcomeContext = undefined;
    return this.fillEpoch;
  }

  rememberLoginOutcomeContext(
    origin: string,
    fields: { username: boolean; password: boolean },
    documentGeneration: number,
    expectedFillEpoch: number,
  ): void {
    if (expectedFillEpoch !== this.fillEpoch) return;

    let currentOrigin: string | null = null;
    try { currentOrigin = this.websiteLoginMetadata.concreteOriginFrom(this.webContents.getURL()); } catch { /* No live document. */ }
    if (!fields.username || !fields.password || documentGeneration !== this.documentGeneration ||
        this.websiteLoginMetadata.concreteOriginFrom(origin) !== origin || currentOrigin !== origin) {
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

  getLoginOutcomeContext(): WebsiteLoginOutcomeContext | null {
    const context = this.loginOutcomeContext;
    return context ? { ...context, fields: { ...context.fields } } : null;
  }

  getCommittedOrigin(): string | null {
    return this.committedOrigin;
  }
}
