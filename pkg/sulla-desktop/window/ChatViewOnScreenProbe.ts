// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrowserWindow, NativeImage, Rectangle, View, WebContents, WebContentsView } from 'electron';

/** When a probe ran relative to the tab reveal. */
export type OnScreenProbePhase = 'firstChatPaint' | 'attached' | 'recheck400' | 'recheck1500';

/**
 * Why a probe did not pass. `hidden` means the tab stopped being the visible tab before it
 * could be judged, so it is not a failure of the view.
 */
export type OnScreenFailure = 'offscreen' | 'black' | 'unverified' | 'hidden';

export interface OnScreenProbeClock {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ChildViewIdentity {
  label: string;
  /** True for another internal tab host; one of those above a chat view covers it. */
  tabHost: boolean;
}

export type ChildViewIdentifier = (view: View) => ChildViewIdentity | null;

export type ChatViewPixelSample =
  | { status: 'captured'; width: number; height: number; blackFraction: number; avgColor: string; allBlack: boolean }
  | { status: 'unavailable' | 'skipped'; reason: string };

export interface ChatViewOnScreenReport {
  phase: OnScreenProbePhase;
  inChildList: boolean;
  childIndex: number;
  childCount: number;
  topOfOrder: boolean;
  /** Labels of the child views stacked above this one, bottom to top. */
  above: string[];
  bounds: Rectangle | null;
  nonZero: boolean;
  contentSize: { width: number; height: number } | null;
  /** Null when the window content size could not be read. */
  onWindow: boolean | null;
  /** View.getVisible() when the Electron build exposes it, otherwise null. */
  visible: boolean | null;
  windowVisible: boolean;
  pixels: ChatViewPixelSample;
  failure: OnScreenFailure | null;
}

export interface ChatViewOnScreenTarget {
  owner: BrowserWindow;
  view: WebContentsView;
  tabId: string;
}

export interface ChildViewSnapshot {
  index: number;
  label: string;
  tabHost: boolean;
  bounds: Rectangle | null;
  visible: boolean | null;
}

/** Reads a window's native child-view stack and names each child without exposing URLs' query strings. */
export class ChildViewInspector {
  constructor(private readonly identify: ChildViewIdentifier) {}

  children(owner: BrowserWindow): View[] {
    try {
      const children = owner.contentView?.children;
      return Array.isArray(children) ? children : [];
    } catch {
      return [];
    }
  }

  identityOf(view: View): ChildViewIdentity {
    try {
      const known = this.identify(view);
      if (known) return known;
    } catch { /* fall through to the generic label */ }
    return { label: this.genericLabel(view), tabHost: false };
  }

  boundsOf(view: View): Rectangle | null {
    try {
      const bounds = view.getBounds?.();
      return bounds && Number.isFinite(bounds.width) && Number.isFinite(bounds.height) ? bounds : null;
    } catch {
      return null;
    }
  }

  visibleOf(view: View): boolean | null {
    try {
      const getVisible = (view as View & { getVisible?: () => boolean }).getVisible;
      return typeof getVisible === 'function' ? Boolean(getVisible.call(view)) : null;
    } catch {
      return null;
    }
  }

  snapshot(owner: BrowserWindow): ChildViewSnapshot[] {
    return this.children(owner).map((view, index) => {
      const identity = this.identityOf(view);
      return { index, label: identity.label, tabHost: identity.tabHost, bounds: this.boundsOf(view), visible: this.visibleOf(view) };
    });
  }

  private genericLabel(view: View): string {
    const webContents = (view as Partial<WebContentsView>).webContents;
    if (!webContents) return 'view';
    try {
      if (webContents.isDestroyed()) return `wc#${ webContents.id }:destroyed`;
      const url = new URL(webContents.getURL());
      const route = url.hash.split('?')[0].slice(0, 40);
      return `wc#${ webContents.id }:${ url.protocol }//${ url.host }${ url.pathname }${ route }`;
    } catch {
      return `wc#${ webContents.id ?? '?' }`;
    }
  }
}

/** Downscales a captured frame and measures how much of it is the startup background or pure black. */
export class ChatViewPixelAnalyzer {
  static readonly DARK_COLORS: readonly (readonly [number, number, number])[] = [
    // CHAT_VIEW_NATIVE_BACKGROUND #0a0e14: the native view's own colour, painted by no theme,
    // so matching it means no renderer frame reached the window (never a dark theme's page).
    [0x0a, 0x0e, 0x14],
    [0, 0, 0],
  ];

  constructor(
    private readonly sampleWidth = 64,
    private readonly tolerance = 2,
    private readonly allBlackThreshold = 0.98,
  ) {}

  analyze(image: NativeImage): ChatViewPixelSample {
    if (image.isEmpty()) return { status: 'unavailable', reason: 'empty-image' };
    const small = image.resize({ width: this.sampleWidth });
    const { width, height } = small.getSize();
    // Electron's toBitmap() is BGRA. Dark matches also accept RGBA so a platform byte-order
    // difference can never hide a black frame.
    const bitmap = small.toBitmap();
    const pixelCount = Math.min(width * height, Math.floor(bitmap.length / 4));
    if (pixelCount <= 0) return { status: 'unavailable', reason: 'empty-bitmap' };

    let dark = 0;
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let offset = 0; offset < pixelCount * 4; offset += 4) {
      const b = bitmap[offset];
      const g = bitmap[offset + 1];
      const r = bitmap[offset + 2];
      red += r;
      green += g;
      blue += b;
      if (this.isDark(r, g, b) || this.isDark(b, g, r)) dark++;
    }
    const blackFraction = Math.round((dark / pixelCount) * 1000) / 1000;
    return {
      status:   'captured',
      width,
      height,
      blackFraction,
      avgColor: this.hex(red / pixelCount, green / pixelCount, blue / pixelCount),
      allBlack: blackFraction >= this.allBlackThreshold,
    };
  }

  private isDark(r: number, g: number, b: number): boolean {
    return ChatViewPixelAnalyzer.DARK_COLORS.some(([tr, tg, tb]) => Math.abs(r - tr) <= this.tolerance
      && Math.abs(g - tg) <= this.tolerance && Math.abs(b - tb) <= this.tolerance);
  }

  private hex(r: number, g: number, b: number): string {
    return `#${ [r, g, b].map(channel => Math.round(channel).toString(16).padStart(2, '0')).join('') }`;
  }
}

/**
 * Proves whether a chat tab's native view is actually on screen: attached, on top of the
 * other tab hosts, sized inside the window, and painting something other than the
 * startup background or black.
 */
export class ChatViewOnScreenProbe {
  static readonly MIN_SIZE = 50;
  static readonly CAPTURE_TIMEOUT_MS = 1_000;

  constructor(
    private readonly inspector: ChildViewInspector,
    private readonly analyzer: ChatViewPixelAnalyzer,
    private readonly clock: OnScreenProbeClock,
    private readonly captureTimeoutMs = ChatViewOnScreenProbe.CAPTURE_TIMEOUT_MS,
  ) {}

  /** `isStillVisible` must say whether the tab is still the window's visible tab; capture never runs otherwise. */
  async probe(target: ChatViewOnScreenTarget, phase: OnScreenProbePhase, isStillVisible: () => boolean): Promise<ChatViewOnScreenReport> {
    const report = this.inspectLayout(target, phase);
    if (!isStillVisible()) return this.withPixels(report, { status: 'skipped', reason: 'tab-hidden' }, 'hidden');
    if (report.failure === 'offscreen') return this.withPixels(report, { status: 'skipped', reason: 'offscreen' }, 'offscreen');
    if (!report.windowVisible) return this.withPixels(report, { status: 'skipped', reason: 'window-hidden' }, 'unverified');

    const pixels = await this.samplePixels(target.view);
    if (!isStillVisible()) return this.withPixels(report, { status: 'skipped', reason: 'tab-hidden' }, 'hidden');
    if (pixels.status !== 'captured') return this.withPixels(report, pixels, 'unverified');
    return this.withPixels(report, pixels, pixels.allBlack ? 'black' : null);
  }

  private inspectLayout(target: ChatViewOnScreenTarget, phase: OnScreenProbePhase): ChatViewOnScreenReport {
    const { owner, view } = target;
    const children = this.inspector.children(owner);
    const childIndex = children.indexOf(view);
    const inChildList = childIndex >= 0;
    const aboveViews = inChildList ? children.slice(childIndex + 1) : [];
    const aboveIdentities = aboveViews.map(child => this.inspector.identityOf(child));
    const topOfOrder = inChildList && aboveIdentities.every(identity => !identity.tabHost);
    const bounds = this.inspector.boundsOf(view);
    const nonZero = !!bounds && bounds.width >= ChatViewOnScreenProbe.MIN_SIZE && bounds.height >= ChatViewOnScreenProbe.MIN_SIZE;
    const contentSize = this.contentSizeOf(owner);
    const onWindow = bounds && contentSize ? this.intersects(bounds, contentSize) : null;
    const visible = this.inspector.visibleOf(view);
    const offscreen = !inChildList || !topOfOrder || !nonZero || onWindow === false || visible === false;

    return {
      phase,
      inChildList,
      childIndex,
      childCount:    children.length,
      topOfOrder,
      above:         aboveIdentities.map(identity => identity.label),
      bounds,
      nonZero,
      contentSize,
      onWindow,
      visible,
      windowVisible: this.windowVisible(owner),
      pixels:        { status: 'skipped', reason: 'pending' },
      failure:       offscreen ? 'offscreen' : null,
    };
  }

  private withPixels(report: ChatViewOnScreenReport, pixels: ChatViewPixelSample, failure: OnScreenFailure | null): ChatViewOnScreenReport {
    return { ...report, pixels, failure };
  }

  private async samplePixels(view: WebContentsView): Promise<ChatViewPixelSample> {
    try {
      if (view.webContents.isDestroyed()) return { status: 'unavailable', reason: 'webcontents-destroyed' };
      const image = await this.captureWithTimeout(view.webContents, this.centreRect(view));
      return this.analyzer.analyze(image);
    } catch (error) {
      return { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /** capturePage() can hang (no compositor frame) or throw; never let it hold the record open. */
  /** Centre half of the view: enough to tell a painted chat from bare background, without a full-frame copy. */
  private centreRect(view: WebContentsView): Rectangle | undefined {
    const bounds = this.inspector.boundsOf(view);
    if (!bounds || bounds.width < 4 || bounds.height < 4) return undefined;
    return { x: Math.floor(bounds.width / 4), y: Math.floor(bounds.height / 4), width: Math.floor(bounds.width / 2), height: Math.floor(bounds.height / 2) };
  }

  private captureWithTimeout(webContents: WebContents, rect?: Rectangle): Promise<NativeImage> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = this.clock.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`capture-timeout-${ this.captureTimeoutMs }ms`));
      }, this.captureTimeoutMs);
      const settle = (action: () => void): void => {
        if (settled) return;
        settled = true;
        this.clock.clearTimeout(timer);
        action();
      };
      try {
        Promise.resolve(rect ? webContents.capturePage(rect) : webContents.capturePage()).then(
          image => settle(() => resolve(image)),
          error => settle(() => reject(error)),
        );
      } catch (error) {
        settle(() => reject(error));
      }
    });
  }

  private contentSizeOf(owner: BrowserWindow): { width: number; height: number } | null {
    try {
      const size = owner.getContentSize?.();
      return Array.isArray(size) && size.length >= 2 ? { width: size[0], height: size[1] } : null;
    } catch {
      return null;
    }
  }

  private windowVisible(owner: BrowserWindow): boolean {
    try {
      return owner.isVisible() && !owner.isMinimized();
    } catch {
      return false;
    }
  }

  private intersects(bounds: Rectangle, size: { width: number; height: number }): boolean {
    const width = Math.min(bounds.x + bounds.width, size.width) - Math.max(bounds.x, 0);
    const height = Math.min(bounds.y + bounds.height, size.height) - Math.max(bounds.y, 0);
    return width > 0 && height > 0;
  }
}

/** Opt-in (SULLA_DEBUG_TAB_VIEWS=1) dump of a window's native child views on every tab attach/detach. */
export class TabViewLayoutDebugLog {
  constructor(
    private readonly inspector: ChildViewInspector,
    private readonly enabled: boolean,
    private readonly writeLine: (line: string) => void,
  ) {}

  dump(owner: BrowserWindow, event: 'attach' | 'detach', tabId: string): void {
    if (!this.enabled) return;
    try {
      if (owner.isDestroyed()) return;
      const children = this.inspector.snapshot(owner).map(child => ({
        i:       child.index,
        view:    child.label,
        bounds:  child.bounds ? `${ child.bounds.width }x${ child.bounds.height }@${ child.bounds.x },${ child.bounds.y }` : null,
        visible: child.visible,
      }));
      this.writeLine(`[TabViews] ${ JSON.stringify({ event, tabId, windowId: owner.id, childCount: children.length, children }) }`);
    } catch { /* debug logging must never affect tab lifecycle */ }
  }
}
