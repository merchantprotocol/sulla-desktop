// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { CaptureSessionLifecycle } from '../effects/CaptureSessionLifecycle';
import { CaptureAudioDriverOwnership } from './CaptureAudioDriverOwnership';

type AsyncMethod = (...args: never[]) => Promise<unknown>;

/** Every Capture Studio media acquisition entry point (UI, setup, RPC and device menus). */
export const CAPTURE_MEDIA_ACQUISITIONS = [
  'acquireScreen', 'acquireScreenForSource', 'switchScreen',
  'acquireCamera', 'acquireCameraForSource', 'switchCameraForSource', 'switchCamera',
  'setCameraQuality', 'setScreenQuality',
] as const;

export type CaptureMediaAcquisitions = Record<(typeof CAPTURE_MEDIA_ACQUISITIONS)[number], AsyncMethod>;

export interface CaptureAudioStartup {
  startMic: (formats?: string[], isCancelled?: () => boolean) => Promise<unknown>;
  stopMic: () => Promise<void>;
  startSpeaker: () => Promise<unknown>;
  stopSpeaker: () => Promise<void>;
}

export interface CaptureNativeSpeakerStartup {
  acquireNative: (isCancelled?: () => boolean) => Promise<MediaStream | null>;
}

/**
 * Device-privacy wiring for Capture Studio source startup: every camera, screen, mic,
 * native-loopback and BlackHole start goes through the session lifecycle, so once the
 * studio starts closing a late start is rejected (its owner releases it) and never published,
 * and close waits for every in-flight source enable.
 */
export class CaptureSourceStartup {
  constructor(private readonly lifecycle: CaptureSessionLifecycle) {}

  /** Replaces each media acquisition method with its lifecycle-protected form. */
  protectMediaSources(mediaSources: CaptureMediaAcquisitions): void {
    for (const key of CAPTURE_MEDIA_ACQUISITIONS) this.protectMethod(mediaSources, key);
  }

  /**
   * The ownership adapter wraps the raw IPC acquisition, so its success receipt is recorded
   * before the outer lifecycle guard can reject a close race. Returns that adapter.
   */
  protectAudio(audioDriver: CaptureAudioStartup, speakerCapture: CaptureNativeSpeakerStartup): CaptureAudioDriverOwnership {
    const audioOwnership = new CaptureAudioDriverOwnership({
      startMic:     audioDriver.startMic.bind(audioDriver),
      stopMic:      audioDriver.stopMic.bind(audioDriver),
      startSpeaker: audioDriver.startSpeaker.bind(audioDriver),
      stopSpeaker:  audioDriver.stopSpeaker.bind(audioDriver),
    });
    audioDriver.startMic = this.lifecycle.protect((formats?: string[], isCancelled?: () => boolean) => audioOwnership.acquireMic(formats, isCancelled));
    audioDriver.startSpeaker = this.lifecycle.protect(() => audioOwnership.acquireSpeaker());
    this.protectMethod(speakerCapture, 'acquireNative');
    return audioOwnership;
  }

  /** A user source enable: skipped once closing, and awaited by close while it runs. */
  startSource(startup: () => Promise<void>): Promise<void> {
    return this.lifecycle.track(startup);
  }

  private protectMethod<T extends object, K extends keyof T>(target: T, key: K): void {
    // protect() keeps the method's exact signature; the casts only bridge the generic key lookup.
    const original = target[key] as unknown as (...args: unknown[]) => Promise<unknown>;
    target[key] = this.lifecycle.protect(original) as unknown as T[K];
  }
}
