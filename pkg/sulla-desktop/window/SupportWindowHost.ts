// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserWindow, shell, type BrowserWindowConstructorOptions } from 'electron';

import { webRoot } from './agentWindowUrl';

export interface SupportWindowHostAdapter {
  getWindow(name: string): BrowserWindow | null;
  createWindow(name: string, url: string, options: BrowserWindowConstructorOptions): BrowserWindow;
  send(channel: string, ...args: unknown[]): void;
  webRoot: string;
}

/**
 * Window host bridge for Support Center.
 * Delegates to window/index.ts when registered in the full Desktop app, and
 * provides a self-contained, navigation-guarded BrowserWindow host in standalone mode.
 */
export class SupportWindowHost {
  private adapter: SupportWindowHostAdapter | null = null;
  private readonly standaloneWindows = new Map<string, BrowserWindow>();

  register(adapter: SupportWindowHostAdapter): void {
    this.adapter = adapter;
  }

  reset(): void {
    this.adapter = null;
    this.standaloneWindows.clear();
  }

  get webRoot(): string {
    return this.adapter?.webRoot ?? webRoot;
  }

  getWindow(name: string): BrowserWindow | null {
    if (this.adapter) {
      return this.adapter.getWindow(name);
    }

    const existing = this.standaloneWindows.get(name);
    if (!existing) {
      return null;
    }
    if (existing.isDestroyed()) {
      this.standaloneWindows.delete(name);
      return null;
    }

    return existing;
  }

  createWindow(name: string, url: string, options: BrowserWindowConstructorOptions): BrowserWindow {
    if (this.adapter) {
      return this.adapter.createWindow(name, url, options);
    }

    const existing = this.getWindow(name);
    if (existing) {
      if (existing.isMinimized()) {
        existing.restore();
      }
      existing.show();
      existing.focus();
      return existing;
    }

    const win = new BrowserWindow(options);
    this.standaloneWindows.set(name, win);

    win.on('closed', () => {
      if (this.standaloneWindows.get(name) === win) {
        this.standaloneWindows.delete(name);
      }
    });

    win.webContents.on('will-navigate', (event, input) => {
      if (this.isInternalUrl(input)) {
        return;
      }
      event.preventDefault();
      this.openExternalSafely(input);
    });

    win.webContents.setWindowOpenHandler((details) => {
      if (this.isInternalUrl(details.url)) {
        void win.webContents.loadURL(details.url);
      } else {
        this.openExternalSafely(details.url);
      }
      return { action: 'deny' };
    });

    void win.loadURL(url);
    return win;
  }

  send(channel: string, ...args: unknown[]): void {
    if (this.adapter) {
      this.adapter.send(channel, ...args);
      return;
    }

    for (const win of this.standaloneWindows.values()) {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, ...args);
      }
    }
  }

  private isInternalUrl(url: string): boolean {
    return url.startsWith(`${ this.webRoot }/`);
  }

  private openExternalSafely(url: string): void {
    if (/^https?:/i.test(url)) {
      void shell.openExternal(url);
    }
  }
}

export const supportWindowHost = new SupportWindowHost();
