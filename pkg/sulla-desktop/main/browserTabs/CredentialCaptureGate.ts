// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { CredentialFilledBrowserSurfaces } from './CredentialFilledBrowserSurfaces';

export class CredentialCaptureGate {
  static readonly blockedCapture = 'Desktop capture is unavailable while a credential-filled browser tab is open.';
  private static shared: CredentialCaptureGate | undefined;

  private readonly recording = new Set<object>();
  private readonly pendingStarts = new Set<object>();

  static processWide(): CredentialCaptureGate {
    return this.shared ??= new CredentialCaptureGate();
  }

  beginScreenshot(surfaces: CredentialFilledBrowserSurfaces): number | null {
    return surfaces.beginRead();
  }

  canPublishScreenshot(surfaces: CredentialFilledBrowserSurfaces, revision: number): boolean {
    return surfaces.canPublish(revision);
  }

  canStartRecording(surfaces: CredentialFilledBrowserSurfaces): boolean {
    return !surfaces.hasLiveTaint();
  }

  beginRecordingStart(surfaces: CredentialFilledBrowserSurfaces): (() => void) | null {
    if (!this.canStartRecording(surfaces)) return null;
    const start = {};
    this.pendingStarts.add(start);
    return () => { this.pendingStarts.delete(start); };
  }

  setRecording(source: object, recording: boolean): void {
    if (recording) this.recording.add(source);
    else this.recording.delete(source);
  }

  isRecording(source: object): boolean {
    return this.recording.has(source);
  }

  canStartFill(): boolean {
    return this.pendingStarts.size === 0 && this.recording.size === 0;
  }
}
