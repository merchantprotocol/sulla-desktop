// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { desktopCapturer } from 'electron';

import { CredentialFilledBrowserSurfaces } from '@pkg/main/browserTabs/CredentialFilledBrowserSurfaces';

import { BaseTool, ToolResponse } from '../base';

/**
 * List screens and/or windows available for capture. The thumbnail size
 * is intentionally small (160×90) — agents use this for selection, not
 * inspection. Use capture/screenshot with the returned id for a full
 * image.
 */
export class ListScreensWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly surfaces = new CredentialFilledBrowserSurfaces()) { super(); }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const kind = String(input.kind || 'all').trim().toLowerCase();
    const types: ('screen' | 'window')[] =
      kind === 'screen' ? ['screen']
      : kind === 'window' ? ['window']
      : ['screen', 'window'];

    const revision = this.surfaces.beginRead();
    const sources = await desktopCapturer.getSources({
      types,
      thumbnailSize: { width: 160, height: 90 },
      fetchWindowIcons: false,
    });

    if (sources.length === 0) {
      return { successBoolean: true, responseString: 'No capturable sources found.' };
    }

    const showNames = this.surfaces.canPublish(revision);
    let screenNumber = 0;
    const lines = [`${ sources.length } source(s):\n`];
    for (const s of sources) {
      const type = s.id.startsWith('screen:') ? 'screen' : 'window';
      const label = showNames ? s.name || '(untitled)' : (type === 'screen' ? `Screen ${ ++screenNumber }` : 'Window');
      lines.push(`- **${ s.id }** [${ type }] ${ label }`);
    }

    return { successBoolean: true, responseString: lines.join('\n') };
  }
}
