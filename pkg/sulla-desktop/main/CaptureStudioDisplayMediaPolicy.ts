// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DesktopCapturerSource, Session, desktopCapturer } from 'electron';

export class CaptureStudioDisplayMediaPolicy {
  constructor(
    private readonly capturer: Pick<typeof desktopCapturer, 'getSources'>,
  ) {}

  register(session: Pick<Session, 'setDisplayMediaRequestHandler'>): void {
    session.setDisplayMediaRequestHandler(async(_request, callback) => {
      // Electron requires a screen source even for loopback-only audio.
      let video: DesktopCapturerSource | undefined;
      try {
        [video] = await this.capturer.getSources({ types: ['screen'] });
      } catch {
        callback({});
        return;
      }
      callback(video ? { video, audio: 'loopback', enableLocalEcho: false } : {});
    });
  }
}
