// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DesktopTabSnapshot } from '@pkg/shared/DesktopTabCommands';

import type { DesktopTabReadScope } from './DesktopTabAccessPolicy';
import type { DesktopTabScreenshotRef, DesktopTabScreenshotSink } from './DesktopTabScreenshotStore';
import { DesktopTabSummaryScript, type DesktopTabSummary } from './DesktopTabSummaryScript';
import type { DesktopTabTimerPort } from './DesktopTabRendererBridge';
import { SystemDesktopTabTimers } from './DesktopTabRendererBridge';
import { InternalTabCaptureError, type CapturableContents, type InternalTabCaptureMethod, type InternalTabSurfacePort } from './InternalTabViewCapture';

/** The agent browser tab surface (TabRegistry's GuestBridge) the reader needs. */
export interface DesktopBrowserTabBridge {
  getPageTitle(): Promise<string>;
  getPageUrl(): Promise<string>;
  getPageText(): Promise<string>;
  execInPage(code: string): Promise<unknown>;
  captureScreenshot(options: { format: 'png' }): Promise<unknown>;
}

export interface DesktopBrowserTabPort {
  /** Null when the tab is not a TabRegistry tab (the existing browser tools can't reach it either). */
  bridge(tabId: string): DesktopBrowserTabBridge | null;
  /** Persist a browser capture the way browser/screenshot does. */
  saveBrowserScreenshot(captured: unknown): Promise<{ assetId: string; path: string; thumbnailPath: string; width: number; height: number; bytes: number }>;
}

export interface DesktopAppTabCapturePort {
  capture(tabId: string): Promise<{ png: Buffer; method: InternalTabCaptureMethod }>;
}

export interface ScreenLockProbe {
  /** True while the session is locked (macOS lock screen / display asleep with lock). */
  isLocked(): boolean;
}

export type DesktopTabCaptureStatus = 'ok' | 'stale' | 'unavailable' | 'not_requested';

export interface DesktopTabReadResult {
  scope:        DesktopTabReadScope;
  summary:      DesktopTabSummary | null;
  textStatus:   'ok' | 'unavailable' | 'refused';
  textReason?:  string;
  capture:      DesktopTabCaptureStatus;
  captureReason?: string;
  captureMethod?: InternalTabCaptureMethod | 'browser-cdp';
  screenshot?:  Pick<DesktopTabScreenshotRef, 'assetId' | 'path' | 'thumbnailPath' | 'width' | 'height' | 'bytes'>;
}

const NOT_RENDERED = 'This tab\'s page is not rendered right now: it has not been opened since launch, or its hidden renderer was released to save memory. Reading never switches tabs; focus_tab (with a reason) renders it.';

/**
 * Reads one tab without focusing or switching anything: a bounded DOM summary
 * and, when asked, a PNG saved to the screenshots folder. App tabs read their
 * own per-tab renderer; agent browser tabs go through TabRegistry's bridge.
 */
export class DesktopTabContentReader {
  constructor(
    private readonly appTabs: InternalTabSurfacePort,
    private readonly appCapture: DesktopAppTabCapturePort,
    private readonly browserTabs: DesktopBrowserTabPort,
    private readonly screenshots: DesktopTabScreenshotSink,
    private readonly lock: ScreenLockProbe,
    private readonly script: DesktopTabSummaryScript = new DesktopTabSummaryScript(),
    private readonly timers: DesktopTabTimerPort = new SystemDesktopTabTimers(),
    private readonly scriptTimeoutMs = 5_000,
  ) {}

  async read(tab: DesktopTabSnapshot, scope: DesktopTabReadScope, wantScreenshot: boolean, scopeReason?: string): Promise<DesktopTabReadResult> {
    if (scope === 'refused') {
      return { scope, summary: null, textStatus: 'refused', textReason: scopeReason, capture: wantScreenshot ? 'unavailable' : 'not_requested', ...(wantScreenshot ? { captureReason: scopeReason } : {}) };
    }
    if (tab.kind === 'browser') return this.readBrowser(tab, scope, wantScreenshot, scopeReason);
    return this.readApp(tab, wantScreenshot);
  }

  private async readApp(tab: DesktopTabSnapshot, wantScreenshot: boolean): Promise<DesktopTabReadResult> {
    const surface = this.appTabs.captureSurface(tab.id);
    const result: DesktopTabReadResult = { scope: 'full', summary: null, textStatus: 'unavailable', capture: wantScreenshot ? 'unavailable' : 'not_requested' };
    if (!surface) {
      result.textReason = NOT_RENDERED;
      if (wantScreenshot) result.captureReason = NOT_RENDERED;
      return result;
    }
    try {
      result.summary = this.script.normalize(await this.runScript(surface.view.webContents));
      result.textStatus = 'ok';
    } catch (error) {
      result.textReason = `Could not read the tab's page: ${ this.message(error) }`;
    }
    if (wantScreenshot) Object.assign(result, await this.captureApp(tab.id));
    return result;
  }

  private async captureApp(tabId: string): Promise<Pick<DesktopTabReadResult, 'capture' | 'captureReason' | 'captureMethod' | 'screenshot'>> {
    const locked = this.lock.isLocked();
    try {
      const { png, method } = await this.appCapture.capture(tabId);
      const ref = await this.screenshots.savePng(png);
      return {
        capture:       locked ? 'stale' : 'ok',
        ...(locked ? { captureReason: 'The screen is locked. Chromium stops compositing while the Mac is locked or the display sleeps, so this image may be the last frame painted before the lock.' } : {}),
        captureMethod: method,
        screenshot:    { assetId: ref.assetId, path: ref.path, thumbnailPath: ref.thumbnailPath, width: ref.width, height: ref.height, bytes: ref.bytes },
      };
    } catch (error) {
      const timedOut = error instanceof InternalTabCaptureError && error.timedOut;
      return {
        capture:       'unavailable',
        captureReason: `${ this.message(error) }${ locked && !timedOut ? ' The screen is locked, which stops Chromium painting.' : '' }`,
      };
    }
  }

  private async readBrowser(tab: DesktopTabSnapshot, scope: DesktopTabReadScope, wantScreenshot: boolean, scopeReason?: string): Promise<DesktopTabReadResult> {
    const bridge = this.browserTabs.bridge(tab.id);
    const result: DesktopTabReadResult = { scope, summary: null, textStatus: 'unavailable', capture: wantScreenshot ? 'unavailable' : 'not_requested' };
    if (!bridge) {
      result.textReason = 'Sulla\'s browser tools cannot reach this browser tab, so its page is not read.';
      if (wantScreenshot) result.captureReason = result.textReason;
      return result;
    }
    try {
      const url = await bridge.getPageUrl();
      result.summary = scope === 'full'
        ? this.script.normalize(await this.withTimeout(bridge.execInPage(this.script.source())), url)
        : this.script.textOnly(await bridge.getPageTitle(), url, await bridge.getPageText());
      result.textStatus = 'ok';
    } catch (error) {
      result.textReason = `Could not read the page: ${ this.message(error) }`;
    }
    if (!wantScreenshot) return result;
    if (scope !== 'full') {
      result.captureReason = scopeReason;
      return result;
    }
    try {
      const ref = await this.browserTabs.saveBrowserScreenshot(await bridge.captureScreenshot({ format: 'png' }));
      const locked = this.lock.isLocked();
      Object.assign(result, {
        capture:       locked ? 'stale' : 'ok',
        ...(locked ? { captureReason: 'The screen is locked; the browser capture may show the last frame painted before the lock.' } : {}),
        captureMethod: 'browser-cdp',
        screenshot:    { assetId: ref.assetId, path: ref.path, thumbnailPath: ref.thumbnailPath, width: ref.width, height: ref.height, bytes: ref.bytes },
      });
    } catch (error) {
      result.captureReason = `Browser capture failed: ${ this.message(error) }`;
    }
    return result;
  }

  private runScript(contents: CapturableContents): Promise<unknown> {
    if (contents.isDestroyed()) return Promise.reject(new Error('the renderer is gone'));
    return this.withTimeout(contents.executeJavaScript(this.script.source(), false));
  }

  private withTimeout<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = this.timers.setTimeout(() => reject(new Error(`no answer within ${ this.scriptTimeoutMs } ms`)), this.scriptTimeoutMs);
      work.then((value) => { this.timers.clearTimeout(timer); resolve(value); }, (error: unknown) => { this.timers.clearTimeout(timer); reject(error); });
    });
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
