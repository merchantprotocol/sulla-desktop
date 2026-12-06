// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Main process — global input event tracking for Capture Studio.
 *
 * Tracks:
 * - Window focus changes (app name, title, screen bounds)
 * - Mouse clicks (position, button)
 *
 * Uses macOS NSWorkspace for window focus and Electron screen APIs
 * for cursor position. Events are sent to the renderer via IPC.
 */

import { exec } from 'child_process';

import { ipcMain, screen } from 'electron';
import { getCaptureStudioContents } from '@pkg/main/captureStudioRpc';

import { CredentialFilledBrowserSurfaces } from './browserTabs/CredentialFilledBrowserSurfaces';

/**
 * Get the currently focused window's app name, title, and bounds (macOS).
 */
function getFocusedWindowInfo(platform: NodeJS.Platform, readTitle: boolean): Promise<{ app: string; title: string; bounds: { x: number; y: number; width: number; height: number } }> {
  return new Promise((resolve) => {
    if (platform !== 'darwin') {
      resolve({ app: '', title: '', bounds: { x: 0, y: 0, width: 0, height: 0 } });
      return;
    }

    const script = `
      tell application "System Events"
        set frontApp to first application process whose frontmost is true
        set appName to name of frontApp
        set winTitle to ""
        set winBounds to {0, 0, 0, 0}
        try
          set frontWindow to front window of frontApp
          ${ readTitle ? 'set winTitle to name of frontWindow' : '' }
          set winBounds to {position of frontWindow, size of frontWindow}
        end try
        return appName & "|" & winTitle & "|" & (item 1 of item 1 of winBounds) & "," & (item 2 of item 1 of winBounds) & "," & (item 1 of item 2 of winBounds) & "," & (item 2 of item 2 of winBounds)
      end tell
    `;

    exec(`osascript -e '${ script.replace(/'/g, "'\\''") }'`, { timeout: 2000 }, (err, stdout) => {
      if (err) {
        resolve({ app: '', title: '', bounds: { x: 0, y: 0, width: 0, height: 0 } });
        return;
      }
      const result = stdout.trim();
      const appEnd = result.indexOf('|');
      const titleEnd = result.lastIndexOf('|');
      const app = appEnd === -1 ? '' : result.slice(0, appEnd);
      const title = readTitle && appEnd < titleEnd ? result.slice(appEnd + 1, titleEnd) : '';
      // A pipe in the native title must not push title text into the bounds.
      const bounds = (titleEnd > appEnd ? result.slice(titleEnd + 1) : '').split(',').map(Number);

      resolve({
        app,
        title,
        bounds: { x: bounds[0] || 0, y: bounds[1] || 0, width: bounds[2] || 0, height: bounds[3] || 0 },
      });
    });
  });
}

class CaptureStudioTracking {
  private focusPollInterval: ReturnType<typeof setInterval> | null = null;
  private clickPollInterval: ReturnType<typeof setInterval> | null = null;
  private lastFocusedApp = '';
  private lastFocusedTitle = '';

  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly surfaces = new CredentialFilledBrowserSurfaces(),
  ) {}

  start(): void {
    if (this.focusPollInterval) return;

    const interval = setInterval(async() => {
      const revision = this.surfaces.beginRead();
      const info = await getFocusedWindowInfo(this.platform, revision !== null);
      if (this.focusPollInterval !== interval) return;

      const showTitle = this.surfaces.canPublish(revision);
      const title = showTitle ? info.title : 'Protected window';
      if (!info.app) {
        if (!showTitle) {
          this.lastFocusedApp = '';
          this.lastFocusedTitle = '';
        }
        return;
      }
      if (info.app !== this.lastFocusedApp || title !== this.lastFocusedTitle) {
        this.lastFocusedApp = info.app;
        this.lastFocusedTitle = title;
        getCaptureStudioContents()?.send('capture-studio:window-focus', { ...info, title });
      }
    }, 500);
    this.focusPollInterval = interval;

    // Electron lacks a global mouse click hook; only poll cursor position.
    this.clickPollInterval = setInterval(() => {
      screen.getCursorScreenPoint();
    }, 100);

    console.log('[CaptureStudioTracking] Started global tracking');
  }

  stop(): void {
    if (!this.focusPollInterval) return;

    clearInterval(this.focusPollInterval);
    if (this.clickPollInterval) clearInterval(this.clickPollInterval);
    this.focusPollInterval = null;
    this.clickPollInterval = null;
    this.lastFocusedApp = '';
    this.lastFocusedTitle = '';

    console.log('[CaptureStudioTracking] Stopped global tracking');
  }
}

export function registerCaptureStudioTracking(platform: NodeJS.Platform = process.platform): void {
  const tracking = new CaptureStudioTracking(platform);
  ipcMain.handle('capture-studio:start-tracking', () => {
    tracking.start();
    return { ok: true };
  });

  ipcMain.handle('capture-studio:stop-tracking', () => {
    tracking.stop();
    return { ok: true };
  });
}
