// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { desktopCapturer } from 'electron';

import { CredentialFilledBrowserSurfaces } from '@pkg/main/browserTabs/CredentialFilledBrowserSurfaces';

import { CAPTURE_PRIVACY_REFUSAL } from './capturePrivacy';
import { BaseTool, ToolResponse } from '../base';

/**
 * List screens and/or windows available for capture. No thumbnails are needed for source selection. Use capture/screenshot with the returned id for a full
 * image.
 */
export class ListScreensWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const surfaces = new CredentialFilledBrowserSurfaces();
    const revision = surfaces.beginRead();
    const refusal = { successBoolean: false, responseString: CAPTURE_PRIVACY_REFUSAL };
    if (revision === null) return refusal;

    const kind = String(input.kind || 'all').trim().toLowerCase();
    const types: ('screen' | 'window')[] =
      kind === 'screen' ? ['screen']
      : kind === 'window' ? ['window']
      : ['screen', 'window'];

    const sources = await desktopCapturer.getSources({
      types,
      thumbnailSize: { width: 0, height: 0 },
      fetchWindowIcons: false,
    }).catch((error: unknown) => {
      if (!surfaces.canPublish(revision)) return [];
      throw error;
    });
    if (!surfaces.canPublish(revision)) return refusal;

    if (sources.length === 0) {
      return { successBoolean: true, responseString: 'No capturable sources found.' };
    }

    const lines = [`${ sources.length } source(s):\n`];
    for (const s of sources) {
      const type = s.id.startsWith('screen:') ? 'screen' : 'window';
      lines.push(`- **${ s.id }** [${ type }] ${ s.name || '(untitled)' }`);
    }

    return { successBoolean: true, responseString: lines.join('\n') };
  }
}
