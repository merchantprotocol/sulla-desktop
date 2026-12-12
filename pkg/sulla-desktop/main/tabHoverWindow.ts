// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'path';

import { app, BrowserWindow, screen, type View, type WebContents } from 'electron';

import { TabHoverCursorWatch, type TabHoverRect } from './TabHoverCursorWatch';

import { TAB_STRIP_POPUP_PALETTE_TOKENS, type TabHoverRequest } from '@pkg/shared/TabStripPopup';

const MAX_TITLE_CODE_POINTS = 200;

interface HoverWindow {
  owner:       BrowserWindow;
  popup:       BrowserWindow;
  ready:       Promise<void>;
  cursorWatch: TabHoverCursorWatch;
  childStops:  (() => void)[];
  requestId?:  string;
  tabId?:      string;
  renameable:  boolean;
  editing:     boolean;
}

type CursorWatchFactory = (onLeave: () => void) => TabHoverCursorWatch;
type ChildContentsLister = (owner: BrowserWindow) => readonly WebContents[];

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

function sanitizeRenameTitle(rawTitle: unknown): string | null {
  if (typeof rawTitle !== 'string') return null;
  const trimmed = rawTitle.trim();

  if (!trimmed) return null;
  const clamped = Array.from(trimmed).slice(0, MAX_TITLE_CODE_POINTS).join('').trim();

  return clamped.length > 0 ? clamped : null;
}

/** A reusable, interactive hover card surface over each agent window's native views. */
export class TabHoverWindow {
  private readonly windows = new Map<number, HoverWindow>();

  constructor(
    private readonly createCursorWatch: CursorWatchFactory = defaultCursorWatch,
    private readonly listChildContents: ChildContentsLister = defaultListChildContents,
  ) {}

  async show(owner: BrowserWindow, request: TabHoverRequest): Promise<void> {
    if (
      owner.isDestroyed() || !owner.isFocused() || !owner.isVisible() || !request.anchor ||
      typeof request.id !== 'string' || !request.id || request.id.length > 128 ||
      !isValidTabRect(request.tabRect) || !isValidPalette(request.palette ?? {}) ||
      typeof request.title !== 'string' || typeof request.status !== 'string' || typeof request.detail !== 'string' ||
      (request.tabId !== undefined && (typeof request.tabId !== 'string' || request.tabId.length > 128))
    ) return;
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
    const hover = this.windows.get(owner.id) ?? this.create(owner);

    hover.cursorWatch.stop();
    hover.requestId = request.id;
    hover.tabId = request.tabId;
    hover.renameable = Boolean(request.renameable && request.tabId);
    hover.editing = false;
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

  hide(owner: BrowserWindow, requestId: string): void {
    const hover = this.windows.get(owner.id);

    if (hover?.requestId === requestId) this.clear(hover);
  }

  setEditing(sender: WebContents, requestId: string, editing: boolean): void {
    const hover = this.findByPopupSender(sender, requestId);

    if (!hover || !hover.renameable) return;
    hover.editing = Boolean(editing);
    hover.cursorWatch.setPaused(hover.editing);
    if (hover.editing && !hover.popup.isDestroyed()) hover.popup.focus();
  }

  rename(sender: WebContents, requestId: string, rawTitle: string): void {
    const hover = this.findByPopupSender(sender, requestId);

    if (!hover || !hover.renameable || !hover.tabId) return;
    const sanitized = sanitizeRenameTitle(rawTitle);
    const { owner, tabId } = hover;

    this.clear(hover, true);
    if (!sanitized) return;
    if (!owner.isDestroyed() && !owner.webContents.isDestroyed() && owner.webContents.isCrashed?.() !== true) {
      owner.webContents.send('tab-hover:renamed', requestId, tabId, sanitized);
    }
  }

  dismiss(sender: WebContents, requestId: string): void {
    const hover = this.findByPopupSender(sender, requestId);

    if (hover) this.clear(hover, true);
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

  private clear(hover: HoverWindow, restoreOwnerFocus = false): void {
    const wasPopupFocused = !hover.popup.isDestroyed() && hover.popup.isFocused();

    hover.cursorWatch.stop();
    this.unwatchChildContents(hover);
    hover.requestId = undefined;
    hover.tabId = undefined;
    hover.renameable = false;
    hover.editing = false;
    if (!hover.popup.isDestroyed() && hover.popup.isVisible()) hover.popup.hide();
    if (restoreOwnerFocus && wasPopupFocused && !hover.owner.isDestroyed() && hover.owner.isVisible()) {
      hover.owner.focus();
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
      parent:         owner,
      show:           false,
      frame:          false,
      transparent:    true,
      focusable:      true,
      resizable:      false,
      skipTaskbar:    true,
      hasShadow:      false,
      webPreferences: { contextIsolation: false, nodeIntegration: true },
    });

    const assets = app.isPackaged ? ['dist', 'app', 'assets'] : ['pkg', 'sulla-desktop', 'assets'];
    const hover: HoverWindow = {
      owner,
      popup,
      ready:       popup.loadFile(path.join(app.getAppPath(), ...assets, 'tab-hover.html')),
      cursorWatch: this.createCursorWatch(() => this.clear(hover)),
      childStops:  [],
      renameable:  false,
      editing:     false,
    };
    const dismiss = () => this.clear(hover);
    const onOwnerBlur = () => {
      if (!popup.isDestroyed() && (hover.editing || popup.isFocused())) return;
      this.clear(hover);
    };
    const onPopupBlur = () => {
      if (!hover.requestId) return;
      if (hover.editing || owner.isDestroyed() || !owner.isFocused()) this.clear(hover);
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
    for (const event of ['hide', 'minimize', 'move', 'resize'] as const) owner.on(event as 'hide', dismiss);
    popup.on('blur', onPopupBlur);
    owner.once('closed', teardown);
    popup.webContents.once('render-process-gone', teardown);
    popup.once('closed', () => {
      this.clear(hover);
      if (this.windows.get(ownerId) === hover) this.windows.delete(ownerId);
      ownerContents.removeListener('did-start-navigation', dismiss);
      ownerContents.removeListener('render-process-gone', dismiss);
      owner.removeListener('blur', onOwnerBlur);
      for (const event of ['hide', 'minimize', 'move', 'resize'] as const) owner.removeListener(event as 'hide', dismiss);
      owner.removeListener('closed', teardown);
    });
    return hover;
  }
}
