// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { CaptureWatchSourceProjector, type CaptureWatchSourceProjectorDependencies } from './CaptureWatchSourceProjector';

function dependencies(overrides: Partial<CaptureWatchSourceProjectorDependencies> = {}): CaptureWatchSourceProjectorDependencies {
  return {
    sources: [],
    screenStreams: {},
    primaryScreenStream: { value: null },
    cameraStreams: {},
    primaryCameraStream: { value: null },
    screenQuality: { value: 'auto' },
    cameraQuality: { value: '720p' },
    cameraQualities: {},
    cameraDeviceIds: {},
    cameraEffectsRevision: { value: 0 },
    effectsMenuRevision: { value: 0 },
    activeScreenSourceId: { value: '' },
    selectedScreenSourceIds: {},
    selectedScreenAreas: {},
    deviceIdMap: {},
    screenSourceOptions: { value: [] },
    cameraDeviceOptions: { value: [] },
    micQualityMode: { value: 'raw' },
    micQualityModes: [{ id: 'raw', label: 'Raw' }],
    pausedSources: {},
    recording: { value: false },
    micLevel: () => 0,
    speakerLevel: () => 0,
    systemAudioMode: { value: 'none' },
    trackFiles: { value: {} },
    cameraEffects: () => ({ autoFrame: false, soften: 0, backgroundBlur: 0 }),
    ...overrides,
  };
}

describe('CaptureWatchSourceProjector', () => {
  it('projects live video facts and paused recording state for the selected stream', () => {
    // risk: recording metadata — rail facts and state must match the actual stream and manifest.
    const stream = {
      getVideoTracks: () => [{ getSettings: () => ({ width: 1920, height: 1080, frameRate: 30 }) }],
    } as unknown as MediaStream;
    const projector = new CaptureWatchSourceProjector(dependencies({
      sources: [{ id: 'screen:secondary', type: 'screen', name: 'Screen', on: true, isVideo: true }],
      screenStreams: { 'screen:secondary': stream },
      screenQuality: { value: '4k' },
      selectedScreenSourceIds: { 'screen:secondary': 'screen:secondary' },
      screenSourceOptions: { value: [{ id: 'screen:secondary', label: 'Display 2' }] },
      pausedSources: { 'screen:secondary': true },
      recording: { value: true },
      trackFiles: { value: { 'screen:secondary': 'screen-secondary.webm' } },
    }));

    expect(projector.project()[0]).toMatchObject({
      id: 'screen:secondary',
      stream,
      state: 'paused',
      quality: '4k',
      details: 'Display 2 · 4K · 1920×1080 · 30 fps',
      trackFile: 'screen-secondary.webm',
    });
  });

  it('keeps an off custom source visible without inventing system-audio details', () => {
    // risk: source attribution — custom audio sources must not be mislabeled as the system route.
    const projector = new CaptureWatchSourceProjector(dependencies({
      sources: [{ id: 'custom:input', type: 'custom', name: 'Custom source', on: false, isVideo: false }],
    }));

    expect(projector.project()[0]).toMatchObject({
      id: 'custom:input',
      state: 'off',
      details: 'Custom source',
      stream: null,
    });
  });

  it('projects a concise start failure reason for a source that remains off', () => {
    // risk: device privacy — users need to know why an automatically requested device stayed off.
    const projector = new CaptureWatchSourceProjector(dependencies({
      sources: [{ id: 'cam', type: 'camera', name: 'Camera', on: false, isVideo: true, errorReason: 'Camera permission denied' }],
    }));

    expect(projector.project()[0]).toMatchObject({ on: false, state: 'off', details: 'Camera permission denied' });
  });

  it('marks a live idle source On instead of Off in Watch', () => {
    // risk: device privacy — Watch must accurately show that an active camera or mic is capturing.
    const projector = new CaptureWatchSourceProjector(dependencies({
      sources: [{ id: 'cam', type: 'camera', name: 'Camera', on: true, isVideo: true }],
    }));

    expect(projector.project()[0]).toMatchObject({ on: true, state: 'on' });
  });
});
