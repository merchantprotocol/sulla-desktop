// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { CaptureSessionLifecycle } from '../effects/CaptureSessionLifecycle';
import { CaptureSourceController, type CaptureControlledSource, type CaptureSourceIntentOptions } from './CaptureSourceController';
import { CaptureSourceStartup, type CaptureMediaAcquisitions } from './CaptureSourceStartup';
import { CaptureWatchDefaultSourceStartup, type CaptureWatchDefaultSource } from './CaptureWatchDefaultSourceStartup';

class PendingStart<T> {
  resolve!: (value: T) => void;
  readonly promise = new Promise<T>(resolve => { this.resolve = resolve; });
}

class CaptureTrackFixture {
  readonly stop = vi.fn();
  readonly track = { readyState: 'live', stop: this.stop } as unknown as MediaStreamTrack;
  readonly stream = {
    active: true,
    getTracks: () => [this.track],
    getVideoTracks: () => [this.track],
  } as unknown as MediaStream;
}

class DefaultSourceFixture {
  readonly sources: CaptureWatchDefaultSource[] = [
    { id: 'screen', type: 'screen', on: false },
    { id: 'cam', type: 'camera', on: false },
    { id: 'mic', type: 'mic', on: false },
    { id: 'system', type: 'system', on: false },
  ];
}

class CaptureSourceControllerFixture {
  readonly sources = new DefaultSourceFixture();
  readonly lifecycle = new CaptureSessionLifecycle();
  readonly sourceStartup = new CaptureSourceStartup(this.lifecycle);
  readonly acquisitions: { id: string; useSystemDefault: boolean | undefined }[] = [];
  readonly releases: string[] = [];
  readonly events: string[] = [];
  readonly statusMessages: string[] = [];
  readonly reportedFailures: string[] = [];
  readonly controller: CaptureSourceController;
  readonly defaultStartup: CaptureWatchDefaultSourceStartup;

  constructor(
    acquireSource: (source: CaptureControlledSource, options: CaptureSourceIntentOptions) => Promise<void> = async() => undefined,
    assertCameraMutable: (sourceId: string) => void = () => undefined,
  ) {
    this.controller = new CaptureSourceController({
      startSource: (sourceId, action) => this.sourceStartup.startSource(sourceId, action),
      isClosing: () => this.lifecycle.isClosing,
      assertCameraMutable,
      acquireSource: async(source, options) => {
        this.acquisitions.push({ id: source.id, useSystemDefault: options.useSystemDefault });
        this.events.push(`source:${source.id}:acquire-start`);
        await acquireSource(source, options);
        this.events.push(`source:${source.id}:acquire-finished`);
      },
      releaseSource: async(source) => { this.releases.push(source.id); this.events.push(`source:${source.id}:release`); },
      setStatusMessage: message => this.statusMessages.push(message),
      afterSourceChange: () => undefined,
      reportFailure: source => this.reportedFailures.push(source.id),
    });
    this.defaultStartup = new CaptureWatchDefaultSourceStartup({
      sources: this.sources.sources,
      ensureSourceOn: (source, options) => this.controller.ensureSourceOn(source, options),
    });
  }

  source(id: string): CaptureWatchDefaultSource {
    return this.sources.sources.find(source => source.id === id)!;
  }
}

describe('CaptureWatchDefaultSourceStartup', () => {
  it('starts only the default camera and microphone and leaves screen and system audio off', async() => {
    // risk: device privacy — only the requested camera and mic should start automatically.
    const fixture = new DefaultSourceFixture();
    const starts: { id: string; useSystemDefault: boolean }[] = [];
    const startup = new CaptureWatchDefaultSourceStartup({
      sources: fixture.sources,
      ensureSourceOn: async(source, options) => {
        starts.push({ id: source.id, useSystemDefault: options.useSystemDefault });
        source.on = true;
      },
    });

    await startup.startDefaults();

    expect(starts).toEqual([
      { id: 'cam', useSystemDefault: true },
      { id: 'mic', useSystemDefault: true },
    ]);
    expect(fixture.sources.map(source => [source.id, source.on])).toEqual([
      ['screen', false], ['cam', true], ['mic', true], ['system', false],
    ]);
  });

  it('uses the real source controller failure path for camera errors and still starts the microphone', async() => {
    // risk: device privacy — camera permission/device failures must not prevent the microphone from starting.
    const fixture = new CaptureSourceControllerFixture(async(source) => {
      if (source.id === 'cam') throw Object.assign(new Error('unavailable'), { name: 'NotFoundError' });
    });

    await fixture.defaultStartup.startDefaults();
    await fixture.defaultStartup.startDefaults();

    expect(fixture.acquisitions.map(source => source.id)).toEqual(['cam', 'mic']);
    expect(fixture.source('cam')).toMatchObject({ on: false, errorReason: 'No camera found' });
    expect(fixture.source('mic')?.on).toBe(true);
    expect(fixture.reportedFailures).toEqual(['cam']);
  });

  it('isolates microphone failure and keeps the camera running', async() => {
    // risk: device privacy — microphone permission/device failures must not tear down the working camera.
    const fixture = new CaptureSourceControllerFixture(async(source) => {
      if (source.id === 'mic') throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    });

    await fixture.defaultStartup.startDefaults();

    expect(fixture.acquisitions.map(source => source.id)).toEqual(['cam', 'mic']);
    expect(fixture.source('cam')?.on).toBe(true);
    expect(fixture.source('mic')).toMatchObject({ on: false, errorReason: 'Microphone permission denied' });
  });

  it('serializes a user toggle during default startup and keeps the final off intent after one acquisition', async() => {
    // risk: device privacy — a pending default start and a user stop cannot start twice or leave a camera running.
    const pendingCamera = new PendingStart<void>();
    const cameraAcquisitionStarted = new PendingStart<void>();
    const fixture = new CaptureSourceControllerFixture(async(source) => {
      if (source.id === 'cam') {
        cameraAcquisitionStarted.resolve();
        await pendingCamera.promise;
      }
    });

    const starting = fixture.defaultStartup.startDefaults();
    await cameraAcquisitionStarted.promise;
    const stopping = fixture.controller.toggleSource(fixture.source('cam'));
    pendingCamera.resolve();
    await Promise.all([starting, stopping]);

    expect(fixture.acquisitions.filter(source => source.id === 'cam')).toHaveLength(1);
    expect(fixture.releases).toEqual(['cam']);
    expect(fixture.events.filter(event => event.startsWith('source:cam:'))).toEqual([
      'source:cam:acquire-start',
      'source:cam:acquire-finished',
      'source:cam:release',
    ]);
    expect(fixture.source('cam').on).toBe(false);
  });

  it('checks ensure-on idempotence inside the tracked source transition', async() => {
    // risk: device privacy — overlapping default-enable intents must not acquire the same camera twice.
    const fixture = new CaptureSourceControllerFixture();
    const camera = fixture.source('cam');

    await Promise.all([
      fixture.controller.ensureSourceOn(camera, { useSystemDefault: true }),
      fixture.controller.ensureSourceOn(camera, { useSystemDefault: true }),
    ]);

    expect(fixture.acquisitions.filter(source => source.id === 'cam')).toHaveLength(1);
    expect(camera.on).toBe(true);
  });

  it('shows an error reason when camera mutability rejects a toggle', async() => {
    // risk: user intent — a camera toggle refused by the mutability guard remains visibly off with a reason.
    const fixture = new CaptureSourceControllerFixture(async() => undefined, () => { throw new Error('Camera is locked while recording'); });

    await fixture.controller.toggleSource(fixture.source('cam'));

    expect(fixture.acquisitions).toEqual([]);
    expect(fixture.statusMessages).toEqual(['Camera is locked while recording']);
    expect(fixture.source('cam')).toMatchObject({ on: false, errorReason: 'Camera could not start: Camera is locked while recording' });
  });

  it('remembers a user-off choice across Watch remounts without restarting that source', async() => {
    // risk: user intent — tab changes or a Watch remount must not re-enable a source the user turned off.
    const fixture = new DefaultSourceFixture();
    const starts: string[] = [];
    const startup = new CaptureWatchDefaultSourceStartup({
      sources: fixture.sources,
      ensureSourceOn: async(source) => { starts.push(source.id); source.on = true; },
    });

    await startup.startDefaults();
    fixture.sources.find(source => source.id === 'cam')!.on = false;
    await startup.startDefaults();

    expect(starts).toEqual(['cam', 'mic']);
    expect(fixture.sources.find(source => source.id === 'cam')?.on).toBe(false);
  });

  it('stops every acquired track when the Studio lifecycle closes', async() => {
    // risk: device privacy — closing Capture Studio must release both camera and microphone tracks.
    const lifecycle = new CaptureSessionLifecycle();
    const sourceStartup = new CaptureSourceStartup(lifecycle);
    const fixture = new DefaultSourceFixture();
    const tracks = new Map<string, CaptureTrackFixture>();
    const startup = new CaptureWatchDefaultSourceStartup({
      sources: fixture.sources,
      ensureSourceOn: (source) => sourceStartup.startSource(source.id, async() => {
        source.on = true;
        tracks.set(source.id, new CaptureTrackFixture());
      }),
    });

    await startup.startDefaults();
    await lifecycle.close(async() => { for (const track of tracks.values()) track.stream.getTracks().forEach(item => item.stop()); });

    expect([...tracks.values()].map(track => track.stop)).toHaveLength(2);
    expect([...tracks.values()].every(track => track.stop.mock.calls.length === 1)).toBe(true);
  });

  it('stops a camera stream that resolves after close has started', async() => {
    // risk: device privacy — a late camera start cannot survive Studio close or leave its indicator on.
    const lifecycle = new CaptureSessionLifecycle();
    const sourceStartup = new CaptureSourceStartup(lifecycle);
    const fixture = new DefaultSourceFixture();
    const pendingCamera = new PendingStart<MediaStream>();
    const cameraCallStarted = new PendingStart<void>();
    const camera = new CaptureTrackFixture();
    const cameraStreams: Record<string, MediaStream> = {};
    const mediaSources = {
      acquireScreen: async() => undefined,
      acquireScreenForSource: async() => undefined,
      switchScreen: async() => undefined,
      acquireCamera: async() => undefined,
      acquireCameraForSource: async() => {
        cameraCallStarted.resolve();
        const stream = await pendingCamera.promise;
        cameraStreams.cam = stream;
        return stream;
      },
      switchCameraForSource: async() => undefined,
      switchCamera: async() => undefined,
      setCameraQuality: async() => undefined,
      setScreenQuality: async() => undefined,
    } as unknown as CaptureMediaAcquisitions;
    sourceStartup.protectMediaSources(mediaSources);
    const acquireCameraForSource = mediaSources.acquireCameraForSource as unknown as (sourceKey: string) => Promise<MediaStream>;
    const startup = new CaptureWatchDefaultSourceStartup({
      sources: fixture.sources,
      ensureSourceOn: (source) => sourceStartup.startSource(source.id, async() => {
        source.on = true;
        if (source.id === 'cam') {
          try { await acquireCameraForSource('cam'); }
          catch (error) { source.on = false; throw error; }
        }
      }),
    });

    const starting = startup.startDefaults();
    await cameraCallStarted.promise;
    const closing = lifecycle.close(async() => { Object.values(cameraStreams).forEach(stream => stream.getTracks().forEach(track => track.stop())); });
    pendingCamera.resolve(camera.stream);
    await Promise.all([starting, closing]);

    expect(camera.stop).toHaveBeenCalledTimes(1);
    expect(fixture.sources.find(source => source.id === 'cam')?.on).toBe(false);
  });

  it('starts each default once per Studio open and permits one fresh start after reopen', async() => {
    // risk: device privacy — repeated mount/start signals cannot double-acquire; a new Studio session can start normally.
    const first = new DefaultSourceFixture();
    const starts: string[] = [];
    const firstStartup = new CaptureWatchDefaultSourceStartup({
      sources: first.sources,
      ensureSourceOn: async(source) => { starts.push(`first:${source.id}`); source.on = true; },
    });
    await firstStartup.startDefaults();
    await firstStartup.startDefaults();

    const reopened = new DefaultSourceFixture();
    const reopenedStartup = new CaptureWatchDefaultSourceStartup({
      sources: reopened.sources,
      ensureSourceOn: async(source) => { starts.push(`reopened:${source.id}`); source.on = true; },
    });
    await reopenedStartup.startDefaults();

    expect(starts).toEqual(['first:cam', 'first:mic', 'reopened:cam', 'reopened:mic']);
  });

  it('wires the one-shot starter to Studio mount and requests the current default camera device', () => {
    // risk: device privacy — lifecycle tests only protect production if Studio starts defaults through the wrapped toggler.
    const sfc = readFileSync(path.resolve('pkg/sulla-desktop/pages/CaptureStudio.vue'), 'utf8');
    expect(sfc).toContain('new CaptureWatchDefaultSourceStartup({');
    expect(sfc).toContain('return studioSource ? sourceController.ensureSourceOn(studioSource, options) : Promise.resolve();');
    expect(sfc).toContain('await defaultSourceStartup.startDefaults();');
    expect(sfc).toContain('options.useSystemDefault ? undefined : deviceIdMap[studioSource.name]');
    expect(sfc).toContain('startSource: (sourceId, action) => sourceStartup.startSource(sourceId, action)');
    expect(sfc).toContain('return sourceController.toggleSource(src, options);');
  });
});
