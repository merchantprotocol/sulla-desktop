// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DesktopCapturerSource, Session, desktopCapturer } from 'electron';

import { CredentialFilledBrowserSurfaces } from './browserTabs/CredentialFilledBrowserSurfaces';

export class CaptureStudioDisplayMediaPolicy {
  constructor(
    private readonly capturer: Pick<typeof desktopCapturer, 'getSources'>,
    private readonly surfaces: CredentialFilledBrowserSurfaces,
  ) {}

  register(session: Pick<Session, 'setDisplayMediaRequestHandler'>): void {
    session.setDisplayMediaRequestHandler(async(_request, callback) => {
      const revision = this.surfaces.beginRead();
      if (revision === null) {
        callback({}); // Electron turns a denied selection into a media-request error.
        return;
      }

      // Electron requires a screen source even for loopback-only audio.
      let video: DesktopCapturerSource | undefined;
      try {
        [video] = await this.capturer.getSources({ types: ['screen'] });
      } catch {
        callback({});
        return;
      }
      callback(video && this.surfaces.canPublish(revision) ? { video, audio: 'loopback', enableLocalEcho: false } : {});
    });
  }
}
