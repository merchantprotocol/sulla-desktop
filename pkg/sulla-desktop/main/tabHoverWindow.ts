// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'path';

import { app, BrowserWindow, screen, type View, type WebContents } from 'electron';

import { TabHoverCursorWatch, type TabHoverRect } from './TabHoverCursorWatch';

import type { TabHoverRequest } from '@pkg/shared/TabStripPopup';

interface HoverWindow {
  popup:       BrowserWindow;
  ready:       Promise<void>;
  cursorWatch: TabHoverCursorWatch;
  childStops:  (() => void)[];
  requestId?:  string;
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

  for (const child of owner.contentView.children) visit(child);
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

/** A single, input-transparent hover surface reused over each agent window's native views. */
export class TabHoverWindow {
  private readonly windows = new Map<number, HoverWindow>();

  constructor(
    private readonly createCursorWatch: CursorWatchFactory = defaultCursorWatch,
    private readonly listChildContents: ChildContentsLister = defaultListChildContents,
  ) {}

  async show(owner: BrowserWindow, request: TabHoverRequest): Promise<void> {
    if (
      owner.isDestroyed() || !owner.isFocused() || !owner.isVisible() || !request.anchor ||
      typeof request.id !== 'string' || !isValidTabRect(request.tabRect)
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
    const width = Math.min(326, workArea.width);
    const bottom = workArea.y + workArea.height;
    const belowStart = Math.max(workArea.y, point.y);
    const aboveEnd = Math.min(bottom, aboveY);
    const belowSpace = bottom - belowStart;
    const aboveSpace = aboveEnd - workArea.y;
    const above = belowSpace < 238 && aboveSpace > belowSpace;
    const height = Math.min(238, above ? aboveSpace : belowSpace);

    if (height < 1) return;
    const hover = this.windows.get(owner.id) ?? this.create(owner);

    hover.cursorWatch.stop();
    hover.requestId = request.id;
    try {
      await hover.ready;
    } catch {
      if (!hover.popup.isDestroyed()) hover.popup.destroy();
      return;
    }
    const { popup } = hover;

    if (popup.isDestroyed() || owner.isDestroyed() || !owner.isFocused() || !owner.isVisible() || hover.requestId !== request.id) return;
    popup.setBounds({
      x: Math.max(workArea.x, Math.min(point.x, workArea.x + workArea.width - width)),
      y: above ? aboveEnd - height : belowStart,
      width,
      height,
    });
    popup.webContents.send('tab-hover:data', { ...request, above });
    popup.showInactive();
    this.watchChildContents(owner, hover);
    hover.cursorWatch.start(tabRect, () =>
      !owner.isDestroyed() && owner.isFocused() && owner.isVisible() &&
      !popup.isDestroyed() && popup.isVisible() && hover.requestId === request.id,
    );
  }

  hide(owner: BrowserWindow, requestId: string): void {
    const hover = this.windows.get(owner.id);

    if (hover?.requestId === requestId) this.clear(hover);
  }

  private clear(hover: HoverWindow): void {
    hover.cursorWatch.stop();
    this.unwatchChildContents(hover);
    hover.requestId = undefined;
    if (!hover.popup.isDestroyed() && hover.popup.isVisible()) hover.popup.hide();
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
      focusable:      false,
      resizable:      false,
      skipTaskbar:    true,
      hasShadow:      false,
      webPreferences: { contextIsolation: false, nodeIntegration: true },
    });

    popup.setIgnoreMouseEvents(true);
    const assets = app.isPackaged ? ['dist', 'app', 'assets'] : ['pkg', 'sulla-desktop', 'assets'];
    const hover: HoverWindow = {
      popup,
      ready:       popup.loadFile(path.join(app.getAppPath(), ...assets, 'tab-hover.html')),
      cursorWatch: this.createCursorWatch(() => this.clear(hover)),
      childStops:  [],
    };
    const dismiss = () => this.clear(hover);
    const teardown = () => {
      this.clear(hover);
      if (!popup.isDestroyed()) popup.destroy();
    };

    const ownerContents = owner.webContents;
    const ownerId = owner.id;

    this.windows.set(ownerId, hover);
    ownerContents.on('did-start-navigation', dismiss);
    ownerContents.on('render-process-gone', dismiss);
    for (const event of ['blur', 'hide', 'minimize', 'move', 'resize'] as const) owner.on(event as 'blur', dismiss);
    owner.once('closed', teardown);
    popup.webContents.once('render-process-gone', teardown);
    popup.once('closed', () => {
      this.clear(hover);
      if (this.windows.get(ownerId) === hover) this.windows.delete(ownerId);
      ownerContents.removeListener('did-start-navigation', dismiss);
      ownerContents.removeListener('render-process-gone', dismiss);
      for (const event of ['blur', 'hide', 'minimize', 'move', 'resize'] as const) owner.removeListener(event as 'blur', dismiss);
      owner.removeListener('closed', teardown);
    });
    return hover;
  }
}
