// SPDX-License-Identifier: GPL-2.0-or-later
// Replaces the CE-1 Electron "source startup" mutant: Capture Studio routes every camera, screen,
// mic, native-loopback and BlackHole start through CaptureSourceStartup, so a start that finishes
// after the studio began closing is rejected (never published) and close waits for it.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { CaptureSessionLifecycle } from '../../../../pages/capture-studio/effects/CaptureSessionLifecycle';
import { CAPTURE_MEDIA_ACQUISITIONS, CaptureSourceStartup, type CaptureMediaAcquisitions } from '../../../../pages/capture-studio/services/CaptureSourceStartup';

/** A start the test finishes by hand, after deciding when close begins. */
class PendingStart<T> {
  resolve!: (value: T) => void;
  readonly promise = new Promise<T>(resolve => { this.resolve = resolve; });
}

class MediaSourcesFixture {
  readonly calls: string[] = [];
  readonly pending = new Map<string, PendingStart<MediaStream>>();

  build(): CaptureMediaAcquisitions {
    const sources = {} as CaptureMediaAcquisitions;
    for (const key of CAPTURE_MEDIA_ACQUISITIONS) {
      sources[key] = () => {
        this.calls.push(key);
        const start = new PendingStart<MediaStream>();
        this.pending.set(key, start);
        return start.promise;
      };
    }
    return sources;
  }
}

class AudioFixture {
  readonly events: string[] = [];
  readonly mic = new PendingStart<{ ok: boolean }>();
  readonly native = new PendingStart<MediaStream | null>();
  readonly driver = {
    startMic:     (_formats?: string[], _isCancelled?: () => boolean): Promise<unknown> => { this.events.push('startMic'); return this.mic.promise; },
    stopMic:      async(): Promise<void> => { this.events.push('stopMic'); },
    startSpeaker: async(): Promise<unknown> => { this.events.push('startSpeaker'); return { ok: true }; },
    stopSpeaker:  async(): Promise<void> => { this.events.push('stopSpeaker'); },
  };

  readonly speaker = {
    acquireNative: (_isCancelled?: () => boolean): Promise<MediaStream | null> => { this.events.push('acquireNative'); return this.native.promise; },
  };
}

const stream = {} as MediaStream;

describe('Capture Studio source startup (device privacy)', () => {
  it('rejects every media acquisition that finishes after close began, and close waits for it', async() => {
    // risk: device privacy, because a camera or screen that finishes starting after the studio closed must never be published.
    const lifecycle = new CaptureSessionLifecycle();
    const fixture = new MediaSourcesFixture();
    const mediaSources = fixture.build();
    new CaptureSourceStartup(lifecycle).protectMediaSources(mediaSources);

    // While open, every protected entry point still delivers its stream.
    for (const key of CAPTURE_MEDIA_ACQUISITIONS) {
      const acquisition = (mediaSources[key] as () => Promise<unknown>)();
      fixture.pending.get(key)!.resolve(stream);
      await expect(acquisition).resolves.toBe(stream);
    }

    const late = (mediaSources.acquireCamera as () => Promise<unknown>)();
    const order: string[] = [];
    const closing = lifecycle.close(async() => { order.push('release'); });
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    // Close is still waiting on the pending start: nothing is released before it settles.
    expect(order).toEqual([]);
    order.push('late start settled');
    fixture.pending.get('acquireCamera')!.resolve(stream);
    await expect(late).rejects.toThrow('Capture Studio is closing');
    await closing;
    expect(order).toEqual(['late start settled', 'release']);

    const callsBefore = fixture.calls.length;
    for (const key of CAPTURE_MEDIA_ACQUISITIONS) {
      await expect((mediaSources[key] as () => Promise<unknown>)()).rejects.toThrow('Capture Studio is closing');
    }
    expect(fixture.calls).toHaveLength(callsBefore);
  });

  it('rejects a late mic or native-loopback start after close, and releases the mic it already obtained', async() => {
    // risk: device privacy, because a microphone or system-audio capture started late must be released, not left running.
    const lifecycle = new CaptureSessionLifecycle();
    const audio = new AudioFixture();
    const ownership = new CaptureSourceStartup(lifecycle).protectAudio(audio.driver, audio.speaker);

    const mic = audio.driver.startMic(['webm-opus'], () => false);
    const native = audio.speaker.acquireNative(() => false);
    const closing = lifecycle.close(async() => { await ownership.releaseMic(); });
    audio.mic.resolve({ ok: true });
    audio.native.resolve(stream);

    await expect(mic).rejects.toThrow('Capture Studio is closing');
    await expect(native).rejects.toThrow('Capture Studio is closing');
    await closing;
    expect(audio.events).toEqual(['startMic', 'acquireNative', 'stopMic']);
    await expect(audio.driver.startSpeaker()).rejects.toThrow('Capture Studio is closing');
    expect(audio.events).not.toContain('startSpeaker');
  });

  it('never runs a source enable requested after close, and close waits for one already running', async() => {
    // risk: device privacy, because a source toggle racing close must finish before resources are released.
    const lifecycle = new CaptureSessionLifecycle();
    const startup = new CaptureSourceStartup(lifecycle);
    const order: string[] = [];
    const running = new PendingStart<void>();
    const enable = startup.startSource('cam', async() => { order.push('enable started'); await running.promise; order.push('enable finished'); });
    for (let tick = 0; tick < 10 && !order.length; tick++) await Promise.resolve();
    expect(order).toEqual(['enable started']);
    const closing = lifecycle.close(async() => { order.push('release'); });
    running.resolve();
    await enable;
    await closing;
    await startup.startSource('cam', async() => { order.push('late enable ran'); });
    expect(order).toEqual(['enable started', 'enable finished', 'release']);
  });

  it('Capture Studio wires its source startup through CaptureSourceStartup', () => {
    // risk: device privacy, because the guarantees above only hold if the studio actually routes its starts through them.
    const sfc = readFileSync(path.resolve('pkg/sulla-desktop/pages/CaptureStudio.vue'), 'utf8');
    expect(sfc).toContain('sourceStartup.protectMediaSources(mediaSources);');
    expect(sfc).toContain('sourceStartup.protectAudio(audioDriver, speakerCapture);');
    expect(sfc).toContain('startSource: (sourceId, action) => sourceStartup.startSource(sourceId, action)');
  });
});
