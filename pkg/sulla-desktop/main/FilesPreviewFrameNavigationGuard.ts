// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';

export interface FilesPreviewFrameNavigationDetails {
  isMainFrame:     boolean;
  url:             string;
  frame?:          { url?: string } | null;
  preventDefault(): void;
}

const PREVIEW_PROTOCOL = 'sulla-files-preview:';
const ALLOWED_HOST_SRCDOC_URL = 'about:srcdoc';

/**
 * Defense-in-depth Electron `will-frame-navigate` guard that prevents any
 * subframe currently loaded at `sulla-files-preview:` from navigating to a
 * non-`sulla-files-preview:` origin while leaving normal browser, webview,
 * and non-preview frames untouched.
 */
export class FilesPreviewFrameNavigationGuard {
  attach(webContents: Pick<WebContents, 'on'>): void {
    webContents.on('will-frame-navigate', (details) => {
      if (this.shouldBlock(details)) {
        details.preventDefault();
      }
    });
  }

  shouldBlock(details: Pick<FilesPreviewFrameNavigationDetails, 'isMainFrame' | 'url' | 'frame'>): boolean {
    if (details.isMainFrame) {
      return false;
    }

    const currentFrameUrl = typeof details.frame?.url === 'string' ? details.frame.url : '';

    if (!currentFrameUrl.startsWith(PREVIEW_PROTOCOL)) {
      return false;
    }

    if (details.url === ALLOWED_HOST_SRCDOC_URL) {
      return false;
    }

    try {
      return new URL(details.url).protocol !== PREVIEW_PROTOCOL;
    } catch {
      return true;
    }
  }
}
