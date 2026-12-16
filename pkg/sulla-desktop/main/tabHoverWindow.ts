// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'path';

import { app, BrowserWindow, screen, type View, type WebContents } from 'electron';

import { TabHoverCursorWatch, type TabHoverRect } from './TabHoverCursorWatch';

import { TAB_STRIP_POPUP_PALETTE_TOKENS, sanitizeTabTitle, type TabHoverRequest } from '@pkg/shared/TabStripPopup';

const BLUR_DISMISS_DELAY_MS = 40;
const EDIT_BLUR_DISMISS_DELAY_MS = 150;
const MIN_POPUP_HEIGHT = 60;
const MAX_POPUP_HEIGHT = 280;

interface HoverWindow {
  owner:            BrowserWindow;
  popup:            BrowserWindow;
  ready:            Promise<void>;
  cursorWatch:      TabHoverCursorWatch;
  childStops:       (() => void)[];
  requestId?:       string;
  tabId?:           string;
  renameable:       boolean;
  editing:          boolean;
  blurDismissTimer?: unknown;
  popupBounds?:     TabHoverRect;
  above:            boolean;
  workArea?:        Electron.Rectangle;
  belowStart:       number;
  aboveEnd:         number;
}

export interface TabHoverDelayClock {
  setTimeout(callback: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
}

type CursorWatchFactory = (onLeave: () => void) => TabHoverCursorWatch;
type ChildContentsLister = (owner: BrowserWindow) => readonly WebContents[];

const defaultDelayClock: TabHoverDelayClock = {
  setTimeout:   (callback, milliseconds) => globalThis.setTimeout(callback, milliseconds),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

function pointInRect(cursor: { x: number; y: number }, rect: TabHoverRect): boolean {
  return Number.isFinite(cursor.x) && Number.isFinite(cursor.y) &&
    cursor.x >= rect.x && cursor.x < rect.x + rect.width &&
    cursor.y >= rect.y && cursor.y < rect.y + rect.height;
}

interface NavigationDetails {
  isMainFrame?:    boolean;
  isSameDocument?: boolean;
}

function defaultCursorWatch(onLeave: () => void): TabHoverCursorWatch {
  return new TabHoverCursorWatch(
    () => screen.getCursorScreenPoint(),
    {
      setInterval: (callback, milliseconds) => globalThis.setInterval(callback, milliseconds),
      clearInterval: handle => globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
    },
    onLeave,
  );
}

function defaultListChildContents(owner: BrowserWindow): WebContents[] {
  const contents = new Set<WebContents>();
  const visit = (view: View): void => {
    const viewContents = (view as View & { webContents?: WebContents }).webContents;

    if (viewContents && !viewContents.isDestroyed()) contents.add(viewContents);
    for (const child of view.children) visit(child);
  };

  for (const child of owner.contentView?.children ?? []) visit(child);
  return [...contents];
}

function isCrossDocumentMainFrameNavigation(
  details: NavigationDetails | undefined,
  isInPlace?: boolean,
  legacyIsMainFrame?: boolean,
): boolean {
  const isMainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : legacyIsMainFrame;
  const isSameDocument = typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : isInPlace;

  return isMainFrame !== false && isSameDocument !== true;
}

function isValidTabRect(rect: unknown): rect is TabHoverRect {
  if (!rect || typeof rect !== 'object') return false;
  const { x, y, width, height } = rect as Record<keyof TabHoverRect, unknown>;
  const values = [x, y, width, height];

  return values.every(value => typeof value === 'number' && Number.isFinite(value)) &&
    Math.abs(x as number) <= 100_000 && Math.abs(y as number) <= 100_000 &&
    (width as number) > 0 && (height as number) > 0 &&
    (width as number) <= 10_000 && (height as number) <= 10_000;
}

function isValidPalette(palette: unknown): boolean {
  if (!palette || typeof palette !== 'object' || Array.isArray(palette)) return false;
  const allowed = new Set<string>(TAB_STRIP_POPUP_PALETTE_TOKENS);

  return Object.entries(palette as Record<string, unknown>).every(([token, value]) =>
    allowed.has(token) && typeof value === 'string' && value.length <= 256 && !/url\s*\(|[;{}]/i.test(value),
  );
}

/** A reusable, interactive hover card surface over each agent window's native views. */
export class TabHoverWindow {
  private readonly windows = new Map<number, HoverWindow>();

  constructor(
    private readonly createCursorWatch: CursorWatchFactory = defaultCursorWatch,
    private readonly listChildContents: ChildContentsLister = defaultListChildContents,
    private readonly delayClock: TabHoverDelayClock = defaultDelayClock,
  ) {}

  async show(owner: BrowserWindow, request: TabHoverRequest): Promise<void> {
    if (
      owner.isDestroyed() || !owner.isFocused() || !owner.isVisible() || !request.anchor ||
      typeof request.id !== 'string' || !request.id || request.id.length > 128 ||
      !isValidTabRect(request.tabRect) || !isValidPalette(request.palette ?? {}) ||
      typeof request.title !== 'string' || typeof request.status !== 'string' || typeof request.detail !== 'string' ||
      (request.tabId !== undefined && (typeof request.tabId !== 'string' || request.tabId.length > 128))
    ) return;
    const existing = this.windows.get(owner.id);

    // Do not interrupt an in-progress inline rename if the pointer brushes another tab.
    if (existing?.editing) return;
    const { x, y } = owner.getContentBounds();
    const zoom = owner.webContents.getZoomFactor();

    if (!Number.isFinite(zoom) || zoom <= 0) return;
    const point = { x: Math.round(x + (request.anchor.x * zoom)), y: Math.round(y + (request.anchor.y * zoom)) };

    const aboveY = Math.round(y + (request.anchor.aboveY * zoom));
    const tabX = x + (request.tabRect.x * zoom);
    const tabY = y + (request.tabRect.y * zoom);
    const tabLeft = Math.floor(tabX);
    const tabTop = Math.floor(tabY);
    const tabRect = {
      x:      tabLeft,
      y:      tabTop,
      width:  Math.ceil(tabX + (request.tabRect.width * zoom)) - tabLeft,
      height: Math.ceil(tabY + (request.tabRect.height * zoom)) - tabTop,
    };

    if (
      ![point.x, point.y, aboveY, tabRect.x, tabRect.y, tabRect.width, tabRect.height].every(Number.isFinite) ||
      tabRect.width < 1 || tabRect.height < 1
    ) return;
    const { workArea } = screen.getDisplayNearestPoint(point);
    const width = Math.min(348, workArea.width);
    const bottom = workArea.y + workArea.height;
    const belowStart = Math.max(workArea.y, point.y);
    const aboveEnd = Math.min(bottom, aboveY);
    const belowSpace = bottom - belowStart;
    const aboveSpace = aboveEnd - workArea.y;
    const preferredHeight = request.renameable ? 196 : 148;
    const above = belowSpace < preferredHeight && aboveSpace > belowSpace;
    const height = Math.min(preferredHeight, above ? aboveSpace : belowSpace);

    if (height < 1) return;
    const hover = existing ?? this.create(owner);
    const replacedId = hover.requestId && hover.requestId !== request.id ? hover.requestId : undefined;

    this.cancelBlurDismiss(hover);
    hover.cursorWatch.stop();
    hover.requestId = request.id;
    hover.tabId = request.tabId;
    hover.renameable = Boolean(request.renameable && request.tabId);
    hover.editing = false;
    if (replacedId) this.sendToOwner(owner, 'tab-hover:closed', { id: replacedId });
    try {
      await hover.ready;
    } catch {
      if (!hover.popup.isDestroyed()) hover.popup.destroy();
      return;
    }
    const { popup } = hover;

    if (popup.isDestroyed() || owner.isDestroyed() || !owner.isFocused() || !owner.isVisible() || hover.requestId !== request.id) return;
    const popupBounds = {
      x: Math.max(workArea.x, Math.min(point.x, workArea.x + workArea.width - width)),
      y: above ? aboveEnd - height : belowStart,
      width,
      height,
    };
    const arrowOffset = Math.max(18, Math.min(width - 28, Math.round((tabRect.x + tabRect.width / 2) - popupBounds.x)));

    hover.popupBounds = popupBounds;
    hover.above = above;
    hover.workArea = workArea;
    hover.belowStart = belowStart;
    hover.aboveEnd = aboveEnd;

    popup.setIgnoreMouseEvents(!hover.renameable);
    popup.setBounds(popupBounds);
    popup.webContents.send('tab-hover:data', {
      ...request,
      renameable: hover.renameable,
      above,
      arrowOffset,
    });
    popup.showInactive();
    this.watchChildContents(owner, hover);
    hover.cursorWatch.start(
      { tabRect, popupRect: popupBounds },
      () =>
        !owner.isDestroyed() &&
        (owner.isFocused() || (!popup.isDestroyed() && popup.isFocused()) || hover.editing) &&
        owner.isVisible() &&
        !popup.isDestroyed() &&
        popup.isVisible() &&
        hover.requestId === request.id,
    );
  }

  hide(owner: BrowserWindow, requestId: string, force = false): void {
    const hover = this.windows.get(owner.id);

    if (hover?.requestId !== requestId) return;
    if (hover.editing && !force) return;
    this.clear(hover, { restoreOwnerFocus: true });
  }

  resize(sender: WebContents, requestId: string, rawHeight: unknown): void {
    if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) return;
    const hover = this.findByPopupSender(sender, requestId);

    if (!hover || !hover.popupBounds || !hover.workArea || hover.popup.isDestroyed()) return;
    const maxVerticalSpace = hover.above
      ? hover.aboveEnd - hover.workArea.y
      : (hover.workArea.y + hover.workArea.height) - hover.belowStart;

    if (maxVerticalSpace < 1) return;
    const clampedHeight = Math.max(MIN_POPUP_HEIGHT, Math.min(MAX_POPUP_HEIGHT, Math.ceil(rawHeight)));
    const nextHeight = Math.max(1, Math.min(clampedHeight, maxVerticalSpace));
    const nextY = hover.above ? hover.aboveEnd - nextHeight : hover.belowStart;
    const nextBounds: TabHoverRect = {
      ...hover.popupBounds,
      y:      nextY,
      height: nextHeight,
    };

    if (nextBounds.height === hover.popupBounds.height && nextBounds.y === hover.popupBounds.y) return;
    hover.popupBounds = nextBounds;
    hover.popup.setBounds(nextBounds);
    hover.cursorWatch.updatePopupRect(nextBounds);
  }

  setEditing(sender: WebContents, requestId: string, editing: boolean): void {
    const hover = this.findByPopupSender(sender, requestId);

    if (!hover || !hover.renameable) return;
    const nextEditing = Boolean(editing);

    hover.editing = nextEditing;
    if (hover.editing) this.cancelBlurDismiss(hover);
    hover.cursorWatch.setPaused(hover.editing);
    if (hover.editing && !hover.popup.isDestroyed()) hover.popup.focus();
    this.sendToOwner(hover.owner, 'tab-hover:editing-state', { id: requestId, editing: nextEditing });
  }

  rename(sender: WebContents, requestId: string, rawTitle: string): void {
    const hover = this.findByPopupSender(sender, requestId);

    if (!hover || !hover.renameable || !hover.tabId) return;
    this.cancelBlurDismiss(hover);
    const sanitized = sanitizeTabTitle(rawTitle);
    const { owner, tabId } = hover;

    this.clear(hover, { restoreOwnerFocus: true, emitClosed: false });
    if (sanitized) {
      this.sendToOwner(owner, 'tab-hover:renamed', requestId, tabId, sanitized);
    }
    this.sendToOwner(owner, 'tab-hover:closed', { id: requestId });
  }

  dismiss(sender: WebContents, requestId: string): void {
    const hover = this.findByPopupSender(sender, requestId);

    if (!hover) return;
    this.cancelBlurDismiss(hover);
    this.clear(hover, { restoreOwnerFocus: true });
  }

  private findByPopupSender(sender: WebContents, requestId: string): HoverWindow | undefined {
    if (typeof requestId !== 'string' || !requestId) return undefined;
    for (const hover of this.windows.values()) {
      if (!hover.popup.isDestroyed() && hover.popup.webContents === sender && hover.requestId === requestId) {
        return hover;
      }
    }
    return undefined;
  }

  private cancelBlurDismiss(hover: HoverWindow): void {
    if (hover.blurDismissTimer !== undefined) {
      this.delayClock.clearTimeout(hover.blurDismissTimer);
      hover.blurDismissTimer = undefined;
    }
  }

  private scheduleOwnerBlurDismiss(hover: HoverWindow): void {
    this.cancelBlurDismiss(hover);
    const expectedId = hover.requestId;

    if (!expectedId) return;
    hover.blurDismissTimer = this.delayClock.setTimeout(() => {
      hover.blurDismissTimer = undefined;
      if (hover.requestId !== expectedId) return;
      if (!hover.owner.isDestroyed() && hover.owner.isFocused()) return;
      if (!hover.popup.isDestroyed() && hover.popup.isFocused()) return;
      if (hover.editing) return;
      if (hover.renameable && hover.popupBounds && pointInRect(screen.getCursorScreenPoint(), hover.popupBounds)) {
        return;
      }
      this.clear(hover, { restoreOwnerFocus: false });
    }, BLUR_DISMISS_DELAY_MS);
  }

  private schedulePopupBlurDismiss(hover: HoverWindow): void {
    this.cancelBlurDismiss(hover);
    const expectedId = hover.requestId;

    if (!expectedId) return;
    // Give the popup renderer's blur -> tab-hover:rename IPC enough margin under load before fallback clear.
    const delayMs = hover.editing ? EDIT_BLUR_DISMISS_DELAY_MS : BLUR_DISMISS_DELAY_MS;

    hover.blurDismissTimer = this.delayClock.setTimeout(() => {
      hover.blurDismissTimer = undefined;
      if (hover.requestId !== expectedId) return;
      if (!hover.popup.isDestroyed() && hover.popup.isFocused()) return;
      if (hover.editing || hover.owner.isDestroyed() || !hover.owner.isFocused()) {
        this.clear(hover, { restoreOwnerFocus: false });
      }
    }, delayMs);
  }

  private sendToOwner(owner: BrowserWindow, channel: string, ...args: unknown[]): void {
    if (!owner.isDestroyed() && !owner.webContents.isDestroyed() && owner.webContents.isCrashed?.() !== true) {
      owner.webContents.send(channel, ...args);
    }
  }

  private clear(
    hover: HoverWindow,
    options: { restoreOwnerFocus?: boolean; emitClosed?: boolean } = {},
  ): void {
    const { restoreOwnerFocus = false, emitClosed = true } = options;
    const closedId = hover.requestId;
    const wasPopupFocused = !hover.popup.isDestroyed() && hover.popup.isFocused();

    this.cancelBlurDismiss(hover);
    hover.cursorWatch.stop();
    this.unwatchChildContents(hover);
    hover.requestId = undefined;
    hover.tabId = undefined;
    hover.renameable = false;
    hover.editing = false;
    hover.popupBounds = undefined;
    hover.workArea = undefined;
    if (!hover.popup.isDestroyed() && hover.popup.isVisible()) hover.popup.hide();
    if (restoreOwnerFocus && wasPopupFocused && !hover.owner.isDestroyed() && hover.owner.isVisible()) {
      hover.owner.focus();
    }
    if (emitClosed && closedId) {
      this.sendToOwner(hover.owner, 'tab-hover:closed', { id: closedId });
    }
  }

  private watchChildContents(owner: BrowserWindow, hover: HoverWindow): void {
    this.unwatchChildContents(hover);
    for (const contents of this.listChildContents(owner)) {
      if (contents.isDestroyed()) continue;
      const onNavigation = (
        details: NavigationDetails | undefined,
        _url?: string,
        isInPlace?: boolean,
        isMainFrame?: boolean,
      ) => {
        if (isCrossDocumentMainFrameNavigation(details, isInPlace, isMainFrame)) this.clear(hover);
      };
      const onRenderProcessGone = () => this.clear(hover);

      contents.on('did-start-navigation', onNavigation);
      contents.on('render-process-gone', onRenderProcessGone);
      hover.childStops.push(() => {
        contents.removeListener('did-start-navigation', onNavigation);
        contents.removeListener('render-process-gone', onRenderProcessGone);
      });
    }
  }

  private unwatchChildContents(hover: HoverWindow): void {
    for (const unsubscribe of hover.childStops.splice(0)) unsubscribe();
  }

  private create(owner: BrowserWindow): HoverWindow {
    const popup = new BrowserWindow({
      parent:           owner,
      show:             false,
      frame:            false,
      transparent:      true,
      focusable:        true,
      acceptFirstMouse: true,
      resizable:        false,
      skipTaskbar:      true,
      hasShadow:        false,
      webPreferences:   { contextIsolation: false, nodeIntegration: true },
    });

    const assets = app.isPackaged ? ['dist', 'app', 'assets'] : ['pkg', 'sulla-desktop', 'assets'];
    const hover: HoverWindow = {
      owner,
      popup,
      ready:       popup.loadFile(path.join(app.getAppPath(), ...assets, 'tab-hover.html')),
      cursorWatch: this.createCursorWatch(() => {
        const restoreFocus = !popup.isDestroyed() && popup.isFocused();

        this.clear(hover, { restoreOwnerFocus: restoreFocus });
      }),
      childStops:  [],
      renameable:  false,
      editing:     false,
      above:       false,
      belowStart:  0,
      aboveEnd:    0,
    };
    const dismiss = () => this.clear(hover);
    const onFocusRegained = () => this.cancelBlurDismiss(hover);
    const onOwnerBlur = () => {
      if (!hover.requestId) return;
      if (!popup.isDestroyed() && (hover.editing || popup.isFocused())) return;
      this.scheduleOwnerBlurDismiss(hover);
    };
    const onPopupBlur = () => {
      if (!hover.requestId) return;
      if (hover.editing || owner.isDestroyed() || !owner.isFocused()) {
        this.schedulePopupBlurDismiss(hover);
      }
    };
    const teardown = () => {
      this.clear(hover);
      if (!popup.isDestroyed()) popup.destroy();
    };

    const ownerContents = owner.webContents;
    const ownerId = owner.id;

    this.windows.set(ownerId, hover);
    ownerContents.on('did-start-navigation', dismiss);
    ownerContents.on('render-process-gone', dismiss);
    owner.on('blur', onOwnerBlur);
    owner.on('focus', onFocusRegained);
    for (const event of ['hide', 'minimize', 'move', 'resize'] as const) owner.on(event as 'hide', dismiss);
    popup.on('blur', onPopupBlur);
    popup.on('focus', onFocusRegained);
    owner.once('closed', teardown);
    popup.webContents.once('render-process-gone', teardown);
    popup.once('closed', () => {
      this.clear(hover);
      if (this.windows.get(ownerId) === hover) this.windows.delete(ownerId);
      ownerContents.removeListener('did-start-navigation', dismiss);
      ownerContents.removeListener('render-process-gone', dismiss);
      owner.removeListener('blur', onOwnerBlur);
      owner.removeListener('focus', onFocusRegained);
      for (const event of ['hide', 'minimize', 'move', 'resize'] as const) owner.removeListener(event as 'hide', dismiss);
      owner.removeListener('closed', teardown);
    });
    return hover;
  }
}
