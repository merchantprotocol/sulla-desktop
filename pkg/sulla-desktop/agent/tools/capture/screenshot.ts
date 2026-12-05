// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { desktopCapturer, screen as electronScreen } from 'electron';

import { CredentialCaptureGate } from '@pkg/main/browserTabs/CredentialCaptureGate';
import { CredentialFilledBrowserSurfaces } from '@pkg/main/browserTabs/CredentialFilledBrowserSurfaces';
import { resolveSullaHomeDir } from '@pkg/agent/utils/sullaPaths';
import { ScreenRecordingPermission } from '@pkg/utils/screenRecordingPermission';

import { BaseTool, ToolResponse } from '../base';

/**
 * Take a PNG screenshot of a screen or window via desktopCapturer and
 * save it under `~/sulla/captures/screenshots/`. Returns the absolute
 * path to the file so the agent can Read it.
 */
export class ScreenshotWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly captureGate = CredentialCaptureGate.processWide(),
    private readonly surfaces = new CredentialFilledBrowserSurfaces(),
  ) { super(); }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const revision = this.captureGate.beginScreenshot(this.surfaces);
    const denied = { successBoolean: false, responseString: CredentialCaptureGate.blockedCapture };
    if (revision === null) return denied;

    const blocked = new ScreenRecordingPermission().blockedReason();
    if (blocked) return { successBoolean: false, responseString: blocked };

    const sourceId = typeof input.sourceId === 'string' ? input.sourceId.trim() : '';
    const kind = sourceId.startsWith('window:') ? 'window'
      : sourceId.startsWith('screen:') ? 'screen'
      : 'screen';

    // Use the primary display's resolution as the thumbnail target so
    // the returned NativeImage is pixel-accurate, not a 160×90 preview.
    const primary = electronScreen.getPrimaryDisplay();
    const { width, height } = primary.size;
    const scaleFactor = primary.scaleFactor || 1;
    const thumbSize = {
      width:  Math.round(width  * scaleFactor),
      height: Math.round(height * scaleFactor),
    };

    const sources = await desktopCapturer.getSources({
      types:         [kind],
      thumbnailSize: thumbSize,
    });

    if (!this.captureGate.canPublishScreenshot(this.surfaces, revision)) return denied;

    let source = sources[0];
    if (sourceId) {
      const match = sources.find(s => s.id === sourceId);
      if (!match) {
        return {
          successBoolean: false,
          responseString: `sourceId "${ sourceId }" not found — call capture/list_screens to see valid ids.`,
        };
      }
      source = match;
    }
    if (!source) {
      return { successBoolean: false, responseString: 'No capturable source available.' };
    }

    const pngBuffer = source.thumbnail.toPNG();
    if (!pngBuffer || pngBuffer.length === 0) {
      return { successBoolean: false, responseString: 'Screenshot produced an empty buffer.' };
    }

    if (!this.captureGate.canPublishScreenshot(this.surfaces, revision)) return denied;

    // ~/sulla/captures/screenshots/YYYY-MM-DD/screenshot-{epochMs}.png
    const now = new Date();
    const y   = now.getFullYear();
    const m   = String(now.getMonth() + 1).padStart(2, '0');
    const d   = String(now.getDate()).padStart(2, '0');
    const day = `${ y }-${ m }-${ d }`;
    const dir = path.join(resolveSullaHomeDir(), 'captures', 'screenshots', day);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `screenshot-${ Date.now() }.png`);
    fs.writeFileSync(file, pngBuffer);

    const size = source.thumbnail.getSize();
    const assetId = `capture_${ Date.now() }_${ Math.random().toString(36).slice(2, 8) }`;
    const ref = {
      assetId,
      path:   file,
      width:  size.width,
      height: size.height,
      bytes:  pngBuffer.length,
    };
    return {
      successBoolean: true,
      responseString: `[${ assetId }] Screenshot captured: ${ source.name || kind } (${ source.id }) — ${ ref.width }×${ ref.height }, ${ ref.bytes } bytes at ${ ref.path }. Use Read on that path to load the image into vision context.`,
      // Attached as an out-of-band field, matching browser/screenshot shape.
      screenshot: ref,
    } as any;
  }
}
