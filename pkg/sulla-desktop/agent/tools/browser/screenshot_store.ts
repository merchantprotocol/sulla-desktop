// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Screenshot store — writes captured screenshots to disk and returns a
// compact reference instead of inline base64. Prevents multi-MB payloads
// from flowing through tool results, IPC, message state, or localStorage.
//
// Layout:
//   ~/sulla/artifacts/screenshots/<assetId>.jpg        full image
//   ~/sulla/artifacts/screenshots/<assetId>.thumb.jpg  300px-wide thumbnail

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { nativeImage } from 'electron';

import { CREDENTIAL_SCREENSHOT_REFUSAL } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import type { CapturedScreenshot, CaptureMetadata } from '@pkg/main/browserTabs/AgentScreenshotCapture';
import paths from '@pkg/utils/paths';

export const LIVE_VIEW_NOTE = "This tab is in the human's view, so it was captured at their pane size. Open/keep agent tabs with active:false to capture at the agent viewport.";

const SCREENSHOT_DIR = path.join(paths.sullaHome, 'artifacts', 'screenshots');
const THUMBNAIL_WIDTH = 300;
const THUMBNAIL_QUALITY = 60;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ScreenshotRef extends CaptureMetadata {
  assetId:       string;
  path:          string;
  thumbnailPath: string;
  width:         number;
  height:        number;
  bytes:         number;
  mediaType:     string;
  capturedAt:    string;
}

function ensureDir(): void {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

function newAssetId(): string {
  return `ss_${ crypto.randomBytes(8).toString('hex') }`;
}

export async function saveScreenshot({ base64, mediaType, metadata }: CapturedScreenshot, isTainted = () => false): Promise<ScreenshotRef> {
  if (isTainted()) throw new Error(CREDENTIAL_SCREENSHOT_REFUSAL);
  ensureDir();

  const assetId = newAssetId();
  const ext = mediaType === 'image/png' ? 'png' : 'jpg';
  const fullPath = path.join(SCREENSHOT_DIR, `${ assetId }.${ ext }`);
  const thumbPath = path.join(SCREENSHOT_DIR, `${ assetId }.thumb.jpg`);

  const buf = Buffer.from(base64, 'base64');

  const img = nativeImage.createFromBuffer(buf);
  const { width, height } = img.getSize();

  // CDP scales the clip by output scale / display DPR; fractional backing
  // coordinates can round either edge by a pixel. Always report decoded size.
  if (width < 1 || height < 1 || Math.abs(width - metadata.viewport.width * metadata.devicePixelRatio) > 1 ||
      Math.abs(height - metadata.cssHeight * metadata.devicePixelRatio) > 1) {
    throw new Error(`Browser returned an unexpected screenshot size: ${ width }×${ height }`);
  }

  const thumbBuf = width > THUMBNAIL_WIDTH
    ? img.resize({ width: THUMBNAIL_WIDTH, quality: 'good' }).toJPEG(THUMBNAIL_QUALITY)
    : img.toJPEG(THUMBNAIL_QUALITY);
  try {
    await fs.promises.writeFile(fullPath, buf);
    if (isTainted()) throw new Error(CREDENTIAL_SCREENSHOT_REFUSAL);
    await fs.promises.writeFile(thumbPath, thumbBuf);
    if (isTainted()) throw new Error(CREDENTIAL_SCREENSHOT_REFUSAL);
  } catch (error) {
    await Promise.allSettled([fs.promises.unlink(fullPath), fs.promises.unlink(thumbPath)]);
    throw error;
  }

  return {
    ...metadata,
    assetId,
    path:          fullPath,
    thumbnailPath: thumbPath,
    width,
    height,
    bytes:         buf.byteLength,
    mediaType,
    capturedAt:    new Date().toISOString(),
  };
}

/** Delete screenshot artifacts older than MAX_AGE_MS. Runs best-effort. */
export async function pruneOldScreenshots(): Promise<void> {
  try {
    ensureDir();
    const entries = await fs.promises.readdir(SCREENSHOT_DIR);
    const cutoff = Date.now() - MAX_AGE_MS;
    let deleted = 0;

    for (const name of entries) {
      const p = path.join(SCREENSHOT_DIR, name);
      try {
        const stat = await fs.promises.stat(p);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          await fs.promises.unlink(p);
          deleted++;
        }
      } catch { /* entry disappeared mid-scan */ }
    }

    if (deleted > 0) {
      console.log(`[screenshotStore] Pruned ${ deleted } screenshots older than ${ MAX_AGE_MS / 3_600_000 }h`);
    }
  } catch (err) {
    console.warn('[screenshotStore] Prune failed:', err instanceof Error ? err.message : err);
  }
}
