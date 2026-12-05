// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'path';

import { app, BrowserWindow, ipcMain, screen } from 'electron';

import type { ModeRailTooltipRequest } from '@pkg/shared/ModeRailTooltip';
import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';

interface TooltipWindow {
  popup: BrowserWindow;
  ready: Promise<void>;
  requestId?: string;
}

/** Renders Browser-mode rail labels above native WebContentsViews without taking focus or input. */
export class ModeRailTooltipWindow {
  private readonly windows = new Map<number, TooltipWindow>();

  async show(owner: BrowserWindow, request: ModeRailTooltipRequest): Promise<void> {
    if (owner.isDestroyed() || !owner.isFocused() || !owner.isVisible() || !this.isValid(request)) return;

    const zoom = owner.webContents.getZoomFactor();
    const bounds = owner.getContentBounds();
    const point = {
      x: Math.round(bounds.x + request.anchor.x * zoom),
      y: Math.round(bounds.y + request.anchor.centerY * zoom),
    };

    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    const { workArea } = screen.getDisplayNearestPoint(point);
    const width = Math.min(Math.ceil(request.width * zoom), workArea.width);
    const height = Math.min(Math.ceil(request.height * zoom), workArea.height);
    const x = Math.max(workArea.x, Math.min(point.x, workArea.x + workArea.width - width));
    const y = Math.max(workArea.y, Math.min(point.y - height / 2, workArea.y + workArea.height - height));
    const tooltip = this.windows.get(owner.id) ?? this.create(owner);

    tooltip.requestId = request.requestId;
    try {
      await tooltip.ready;
    } catch {
      if (!tooltip.popup.isDestroyed()) tooltip.popup.destroy();
      return;
    }

    const { popup } = tooltip;

    if (popup.isDestroyed() || owner.isDestroyed() || !owner.isFocused() || !owner.isVisible() || tooltip.requestId !== request.requestId) return;

    popup.setBounds({ x, y, width, height });
    popup.webContents.send('mode-rail-tooltip:data', { requestId: request.requestId, text: request.text, style: request.style });
    popup.showInactive();
  }

  hide(owner: BrowserWindow, requestId: string): void {
    const tooltip = this.windows.get(owner.id);

    if (tooltip?.requestId === requestId) this.clear(tooltip);
  }

  private isValid(request: ModeRailTooltipRequest): boolean {
    if (!request || typeof request.requestId !== 'string' || !/^[\w-]{1,100}$/.test(request.requestId)) return false;
    if (typeof request.text !== 'string' || !request.text.trim() || request.text.length > 2_000) return false;
    if (!request.anchor || !Number.isFinite(request.anchor.x) || !Number.isFinite(request.anchor.centerY)) return false;
    if (!Number.isFinite(request.width) || request.width <= 0 || request.width > 4_000) return false;
    if (!Number.isFinite(request.height) || request.height <= 0 || request.height > 200) return false;

    return !!request.style && Object.values(request.style).every(value => typeof value === 'string' && value.length <= 500);
  }

  private clear(tooltip: TooltipWindow): void {
    tooltip.requestId = undefined;
    if (!tooltip.popup.isDestroyed()) tooltip.popup.hide();
  }

  private create(owner: BrowserWindow): TooltipWindow {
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
    const tooltip: TooltipWindow = { popup, ready: popup.loadFile(path.join(app.getAppPath(), ...assets, 'mode-rail-tooltip.html')) };
    const dismiss = () => this.clear(tooltip);
    const teardown = () => {
      if (!popup.isDestroyed()) popup.destroy();
    };
    const ownerContents = owner.webContents;
    const ownerId = owner.id;

    this.windows.set(ownerId, tooltip);
    ownerContents.on('did-start-navigation', dismiss);
    ownerContents.on('render-process-gone', dismiss);
    for (const event of ['blur', 'hide', 'minimize', 'move', 'resize'] as const) owner.on(event as 'blur', dismiss);
    owner.once('closed', teardown);
    popup.webContents.once('render-process-gone', teardown);
    popup.once('closed', () => {
      if (this.windows.get(ownerId) === tooltip) this.windows.delete(ownerId);
      ownerContents.removeListener('did-start-navigation', dismiss);
      ownerContents.removeListener('render-process-gone', dismiss);
      for (const event of ['blur', 'hide', 'minimize', 'move', 'resize'] as const) owner.removeListener(event as 'blur', dismiss);
      owner.removeListener('closed', teardown);
    });

    return tooltip;
  }
}

export function registerModeRailTooltipIpc(): void {
  const tooltip = new ModeRailTooltipWindow();

  ipcMain.on('mode-rail-tooltip:show', (event, request: ModeRailTooltipRequest) => {
    const owner = agentWindowFromSender(event.sender);

    if (owner?.webContents === event.sender && event.senderFrame === event.sender.mainFrame && request) {
      void tooltip.show(owner, request).catch(error => console.error('[ModeRailTooltip] Could not show native tooltip', error));
    }
  });
  ipcMain.on('mode-rail-tooltip:hide', (event, requestId: string) => {
    const owner = agentWindowFromSender(event.sender);

    if (owner?.webContents === event.sender && event.senderFrame === event.sender.mainFrame && typeof requestId === 'string') tooltip.hide(owner, requestId);
  });
}
