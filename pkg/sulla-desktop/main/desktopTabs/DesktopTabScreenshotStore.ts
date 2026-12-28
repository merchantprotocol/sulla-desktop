// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { nativeImage } from 'electron';

import paths from '@pkg/utils/paths';

export interface DesktopTabScreenshotRef {
  assetId:       string;
  path:          string;
  thumbnailPath: string;
  width:         number;
  height:        number;
  bytes:         number;
  mediaType:     'image/png';
  capturedAt:    string;
}

export interface DesktopTabScreenshotSink {
  savePng(png: Buffer): Promise<DesktopTabScreenshotRef>;
}

/**
 * Writes an app-tab capture next to the browser screenshots
 * (~/sulla/artifacts/screenshots/ss_<id>.png + .thumb.jpg), so the existing
 * 24-hour prune in browser/screenshot_store removes them too. Tool results
 * carry the path, never inline base64.
 */
export class DesktopTabScreenshotStore implements DesktopTabScreenshotSink {
  private static readonly THUMBNAIL_WIDTH = 300;
  private static readonly THUMBNAIL_QUALITY = 60;

  constructor(
    private readonly directory: string = path.join(paths.sullaHome, 'artifacts', 'screenshots'),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async savePng(png: Buffer): Promise<DesktopTabScreenshotRef> {
    const image = nativeImage.createFromBuffer(png);
    const { width, height } = image.getSize();
    if (width < 1 || height < 1) throw new Error('The capture was empty.');
    await fs.promises.mkdir(this.directory, { recursive: true });
    const assetId = `ss_${ crypto.randomBytes(8).toString('hex') }`;
    const fullPath = path.join(this.directory, `${ assetId }.png`);
    const thumbPath = path.join(this.directory, `${ assetId }.thumb.jpg`);
    const thumb = width > DesktopTabScreenshotStore.THUMBNAIL_WIDTH
      ? image.resize({ width: DesktopTabScreenshotStore.THUMBNAIL_WIDTH, quality: 'good' }).toJPEG(DesktopTabScreenshotStore.THUMBNAIL_QUALITY)
      : image.toJPEG(DesktopTabScreenshotStore.THUMBNAIL_QUALITY);
    try {
      await fs.promises.writeFile(fullPath, png);
      await fs.promises.writeFile(thumbPath, thumb);
    } catch (error) {
      await Promise.allSettled([fs.promises.unlink(fullPath), fs.promises.unlink(thumbPath)]);
      throw error;
    }
    return { assetId, path: fullPath, thumbnailPath: thumbPath, width, height, bytes: png.byteLength, mediaType: 'image/png', capturedAt: this.now().toISOString() };
  }
}
