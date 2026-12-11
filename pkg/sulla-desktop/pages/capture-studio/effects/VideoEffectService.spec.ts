// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import type { FrameCompositor } from './FrameCompositor';
import type { PersonInference } from './PersonInference';
import { BrowserFrameSurface, CameraEffectSession, type FrameSurface } from './VideoEffectService';

const enabled = { autoFrame: false, soften: 0.5, backgroundBlur: 0 };
const disabled = { autoFrame: false, soften: 0, backgroundBlur: 0 };

function stream(track: object = {}): MediaStream {
  return { getVideoTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
}

function sessionParts(raw: MediaStream, output: MediaStream) {
  let scheduled: ((timestamp: number) => void) | undefined;
  const video = { currentTime: 1 } as HTMLVideoElement;
  const surface = {
    video,
    canvas: {} as HTMLCanvasElement,
    open: vi.fn(async() => output),
    schedule: vi.fn((callback: (timestamp: number) => void) => { scheduled = callback; return 1; }),
    cancel: vi.fn(), drawRaw: vi.fn(), now: () => 0, emitFrame: vi.fn(), close: vi.fn(),
  } satisfies FrameSurface;
  const inference = { initialize: vi.fn(async() => {}), infer: vi.fn(async() => undefined), close: vi.fn() } as unknown as PersonInference;
  const compositor = { draw: vi.fn(), close: vi.fn() } as unknown as FrameCompositor;
  return { surface, inference, compositor, scheduled: () => scheduled, raw };
}

describe('CameraEffectSession', () => {
  // Story: Jonathon records and previews the raw camera track when every effect is off, without a canvas conversion
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md A1/A2
  // Catches: an effects-disabled camera being replaced by a generated or canvas-backed stream
  it('returns the exact raw stream without opening the effect surface when effects are off', async() => {
    const raw = stream();
    const parts = sessionParts(raw, stream());
    const session = new CameraEffectSession(raw, disabled, parts.inference, parts.compositor, parts.surface, vi.fn());

    await session.start();

    expect(session.stream).toBe(raw);
    expect(parts.surface.open).not.toHaveBeenCalled();
    expect(parts.inference.initialize).not.toHaveBeenCalled();
  });

  // Story: Jonathon keeps one stable processed camera track if a running effect fails, so recordings do not swap tracks mid-file
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md existing protected behavior
  // Catches: a post-start inference failure replacing the recorder's output track with the raw track
  it('keeps the same output stream after a running effect fails', async() => {
    const raw = stream();
    const output = stream();
    const parts = sessionParts(raw, output);
    const failure = vi.fn();
    const session = new CameraEffectSession(raw, enabled, parts.inference, parts.compositor, parts.surface, failure);
    await session.start();
    expect(session.stream).toBe(output);

    vi.mocked(parts.inference.infer).mockRejectedValueOnce(new Error('inference stopped'));
    (parts.surface.video as { currentTime: number }).currentTime = 2;
    parts.scheduled()?.(100);
    await Promise.resolve();
    await Promise.resolve();

    expect(session.stream).toBe(output);
    expect(parts.surface.drawRaw).toHaveBeenCalled();
    expect(failure).toHaveBeenCalled();
  });

  // Story: Capture Studio can close an effect session repeatedly without double-releasing camera resources
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md existing protected behavior
  // Catches: duplicate teardown stopping or releasing the same effect output twice
  it('shares one idempotent close operation', async() => {
    const raw = stream();
    const parts = sessionParts(raw, stream());
    const session = new CameraEffectSession(raw, disabled, parts.inference, parts.compositor, parts.surface, vi.fn());
    await session.start();

    const first = session.close();
    const second = session.close();
    expect(second).toBe(first);
    await first;
    expect(parts.surface.close).toHaveBeenCalledTimes(1);
    expect(parts.compositor.close).toHaveBeenCalledTimes(1);
  });
});

describe('BrowserFrameSurface', () => {
  // Story: Jonathon can enable camera effects without the processed output being capped at 1280x720
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md A5/A6
  // Catches: the effects canvas or its output track shrinking a native camera frame to 720p
  it('creates the processed output at the raw camera frame dimensions', async() => {
    const outputTrack = { stop: vi.fn(), getSettings: () => ({ width: canvas.width, height: canvas.height }) };
    const canvas = {
      width: 0, height: 0,
      getContext: vi.fn(() => ({})),
      captureStream: vi.fn(() => stream(outputTrack)),
    } as unknown as HTMLCanvasElement;
    const input = { width: 0, height: 0, getContext: vi.fn(() => ({})) } as unknown as HTMLCanvasElement;
    const video = {
      muted: false, playsInline: false, srcObject: null,
      videoWidth: 3840, videoHeight: 2160,
      play: vi.fn(async() => {}), pause: vi.fn(),
    } as unknown as HTMLVideoElement;
    let canvasCount = 0;
    const document = { createElement: (tag: string) => tag === 'video' ? video : (++canvasCount === 1 ? canvas : input) } as unknown as Document;
    const window = { performance: { now: () => 0 }, setTimeout: vi.fn(), clearTimeout: vi.fn() } as unknown as Window;
    const raw = stream({});
    const surface = new BrowserFrameSurface(document, window);

    const output = await surface.open(raw);

    expect(output.getVideoTracks()[0].getSettings()).toEqual({ width: 3840, height: 2160 });
  });
});
