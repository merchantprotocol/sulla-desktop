// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { CaptureSessionLifecycle } from '../effects/CaptureSessionLifecycle';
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

describe('CaptureWatchDefaultSourceStartup', () => {
  it('starts only the default camera and microphone and leaves screen and system audio off', async() => {
    // risk: device privacy — only the requested camera and mic should start automatically.
    const fixture = new DefaultSourceFixture();
    const starts: { id: string; useSystemDefault: boolean }[] = [];
    const startup = new CaptureWatchDefaultSourceStartup({
      sources: fixture.sources,
      startSource: async(source, options) => {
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

  it('isolates camera failure, reports a short reason, and attempts each start once', async() => {
    // risk: device privacy — camera permission/device failures must not prevent the microphone from starting.
    const fixture = new DefaultSourceFixture();
    const starts: string[] = [];
    const startup = new CaptureWatchDefaultSourceStartup({
      sources: fixture.sources,
      startSource: async(source) => {
        starts.push(source.id);
        if (source.id === 'cam') throw Object.assign(new Error('unavailable'), { name: 'NotFoundError' });
        source.on = true;
      },
    });

    await startup.startDefaults();
    await startup.startDefaults();

    expect(starts).toEqual(['cam', 'mic']);
    expect(fixture.sources.find(source => source.id === 'cam')).toMatchObject({ on: false, errorReason: 'No camera found' });
    expect(fixture.sources.find(source => source.id === 'mic')?.on).toBe(true);
  });

  it('isolates microphone failure and keeps the camera running', async() => {
    // risk: device privacy — microphone permission/device failures must not tear down the working camera.
    const fixture = new DefaultSourceFixture();
    const starts: string[] = [];
    const startup = new CaptureWatchDefaultSourceStartup({
      sources: fixture.sources,
      startSource: async(source) => {
        starts.push(source.id);
        if (source.id === 'mic') throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
        source.on = true;
      },
    });

    await startup.startDefaults();

    expect(starts).toEqual(['cam', 'mic']);
    expect(fixture.sources.find(source => source.id === 'cam')?.on).toBe(true);
    expect(fixture.sources.find(source => source.id === 'mic')).toMatchObject({ on: false, errorReason: 'Microphone permission denied' });
  });

  it('remembers a user-off choice across Watch remounts without restarting that source', async() => {
    // risk: user intent — tab changes or a Watch remount must not re-enable a source the user turned off.
    const fixture = new DefaultSourceFixture();
    const starts: string[] = [];
    const startup = new CaptureWatchDefaultSourceStartup({
      sources: fixture.sources,
      startSource: async(source) => { starts.push(source.id); source.on = true; },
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
      startSource: (source) => sourceStartup.startSource(async() => {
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
    const startup = new CaptureWatchDefaultSourceStartup({
      sources: fixture.sources,
      startSource: (source) => sourceStartup.startSource(async() => {
        source.on = true;
        if (source.id === 'cam') {
          try { await mediaSources.acquireCameraForSource('cam'); }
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
      startSource: async(source) => { starts.push(`first:${source.id}`); source.on = true; },
    });
    await firstStartup.startDefaults();
    await firstStartup.startDefaults();

    const reopened = new DefaultSourceFixture();
    const reopenedStartup = new CaptureWatchDefaultSourceStartup({
      sources: reopened.sources,
      startSource: async(source) => { starts.push(`reopened:${source.id}`); source.on = true; },
    });
    await reopenedStartup.startDefaults();

    expect(starts).toEqual(['first:cam', 'first:mic', 'reopened:cam', 'reopened:mic']);
  });

  it('wires the one-shot starter to Studio mount and requests the current default camera device', () => {
    // risk: device privacy — lifecycle tests only protect production if Studio starts defaults through the wrapped toggler.
    const sfc = readFileSync(path.resolve('pkg/sulla-desktop/pages/CaptureStudio.vue'), 'utf8');
    expect(sfc).toContain('new CaptureWatchDefaultSourceStartup({');
    expect(sfc).toContain('return studioSource ? toggleSrc(studioSource, options) : Promise.resolve();');
    expect(sfc).toContain('await defaultSourceStartup.startDefaults();');
    expect(sfc).toContain('options.useSystemDefault ? undefined : deviceIdMap[src.name]');
    expect(sfc).toMatch(/async function toggleSrc\(src: Source, options: \{ useSystemDefault\?: boolean \} = \{\}\) \{\n {2}return sourceStartup\.startSource\(/);
  });
});
