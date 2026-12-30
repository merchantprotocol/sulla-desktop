// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { BackgroundOutputLock } from '../../../../tools/video/BackgroundOutputLock';
import { BackgroundRemovalPreflight } from '../../../../tools/video/BackgroundRemovalPreflight';
import { videoToolManifests } from '../../../../tools/video/manifests';
import { VisualToolService } from '../../../../tools/video/VisualToolService';
import { hostOutputService } from './hostMedia';

let dir: string;
afterEach(async() => { if (dir) await rm(dir, { recursive: true, force: true }); });

describe('background removal safety', () => {
  // Story: Jonathon can run requested background removal without the generic 120 s deadline cutting it off.
  // Asked: 2026-12-30 · Source: Coding Manager epic acceptance brief
  // Catches: the tool being relayed with the short default deadline instead of its 30-minute budget
  it('assigns background removal a 30-minute manifest deadline', () => {
    const manifest = videoToolManifests.find(tool => tool.name === 'remove_or_blur_background');
    expect(manifest?.deadlineMs).toBe(30 * 60_000);
  });

  // Story: Jonathon can process supported clips and gets a clear up-front refusal for work that cannot fit.
  // Asked: 2026-12-30 · Source: Coding Manager epic acceptance brief
  // Catches: unknown duration being rejected or a 2-minute 1080p clip being rejected by an incorrect rate estimate
  it('skips unknown duration and uses the 4 fps estimate for a 2-minute 1080p clip', () => {
    const preflight = new BackgroundRemovalPreflight();
    expect(() => preflight.assertFits({ container: 'mp4', duration: Number.NaN, streams: [{ type: 'video', width: 1920, height: 1080, frameRate: 30 }] })).not.toThrow();
    expect(() => preflight.assertFits({ container: 'mp4', duration: 120, streams: [{ type: 'video', width: 1920, height: 1080, frameRate: 30 }] })).not.toThrow();
  });

  // Story: Jonathon cannot get two writes to the same background-removal output at once.
  // Asked: 2026-12-30 · Source: Coding Manager epic acceptance brief
  // Catches: concurrent output acquisition succeeding twice and allowing corruption
  it('refuses a second lease for the same output while the first is held', async() => {
    dir = await mkdtemp(path.join(tmpdir(), 'bg-lock-'));
    const lock = new BackgroundOutputLock(hostOutputService(dir));
    const first = await lock.acquire(path.join(dir, 'result.mp4'));
    await expect(lock.acquire(path.join(dir, 'result.mp4'))).rejects.toThrow(/already writing/);
    await first.release();
  });

  // Story: Jonathon never receives a partial background-removal file as the final output after a media error.
  // Asked: 2026-12-30 · Source: Coding Manager epic acceptance brief
  // Catches: temp segmentation/output artifacts surviving failure or a partial file appearing at the destination
  it('cleans temporary files and leaves the destination unpublished after an encode error', async() => {
    dir = await mkdtemp(path.join(tmpdir(), 'bg-cleanup-'));
    const input = path.join(dir, 'input.mp4');
    const output = path.join(dir, 'final.mp4');
    await writeFile(input, 'synthetic input');
    const files = hostOutputService(dir);
    const validation = { media: async() => ({ path: input, probe: { container: 'mp4', duration: 37, streams: [{ type: 'video', width: 1920, height: 1080, frameRate: 30 }] } }) };
    const toolchain = { requireBinary: async(name: string) => `/synthetic/${name}`, requirePython: async() => '/synthetic/python', requireModel: async() => '/synthetic/model' };
    const runner = {
      run: async() => ({ stdout: '{"frames":1}', stderr: '' }),
      runFfmpeg: async() => { throw new Error('synthetic encode failure'); },
    };
    const service = new VisualToolService(toolchain as any, runner as any, files, validation as any);
    await expect(service.removeOrBlurBackground(input, { mode: 'remove', output })).rejects.toThrow(/synthetic encode failure/);
    await expect(files.access(output)).rejects.toThrow();
    expect((await readdir(dir)).some(name => name.includes('.partial-') || name.includes('.segmented-'))).toBe(false);
  });

  // Story: Jonathon can cancel background removal without leaving a partial final file or temporary artifact.
  // Asked: 2026-12-30 · Source: Coding Manager epic acceptance brief
  // Catches: cancellation during encoding publishing or retaining partial output
  it('cleans temporary files and leaves the destination unpublished after cancellation', async() => {
    dir = await mkdtemp(path.join(tmpdir(), 'bg-cancel-'));
    const input = path.join(dir, 'input.mp4');
    const output = path.join(dir, 'final.mp4');
    await writeFile(input, 'synthetic input');
    const files = hostOutputService(dir);
    const validation = { media: async() => ({ path: input, probe: { container: 'mp4', duration: 37, streams: [{ type: 'video', width: 1920, height: 1080, frameRate: 30 }] } }) };
    const toolchain = { requireBinary: async(name: string) => `/synthetic/${name}`, requirePython: async() => '/synthetic/python', requireModel: async() => '/synthetic/model' };
    const controller = new AbortController();
    const runner = {
      run: async(_command: string, args: string[]) => { await writeFile(args[args.indexOf('--output') + 1], 'partial'); return { stdout: '{"frames":1}', stderr: '' }; },
      runFfmpeg: async() => { controller.abort(); throw new Error('Action cancelled'); },
    };
    const service = new VisualToolService(toolchain as any, runner as any, files, validation as any);
    await expect(service.removeOrBlurBackground(input, { mode: 'remove', output }, controller.signal)).rejects.toThrow(/cancel/i);
    await expect(files.access(output)).rejects.toThrow();
    expect((await readdir(dir)).some(name => name.includes('.partial-') || name.includes('.segmented-'))).toBe(false);
  });

  // Story: Jonathon's background-removal output is never overwritten or removed if another writer creates it during processing.
  // Asked: 2026-12-30 · Source: Coding Manager follow-up after review fix #4834
  // Catches: publishing over, or failure cleanup deleting, a file this call did not create
  it('refuses an output created during processing and leaves the other writer file untouched', async() => {
    dir = await mkdtemp(path.join(tmpdir(), 'bg-race-'));
    const input = path.join(dir, 'input.mp4');
    const output = path.join(dir, 'final.mp4');
    await writeFile(input, 'synthetic input');
    const files = hostOutputService(dir);
    const validation = { media: async() => ({ path: input, probe: { container: 'mp4', duration: 37, streams: [{ type: 'video', width: 1920, height: 1080, frameRate: 30 }] } }) };
    const toolchain = { requireBinary: async(name: string) => `/synthetic/${name}`, requirePython: async() => '/synthetic/python', requireModel: async() => '/synthetic/model' };
    const runner = {
      run: async() => ({ stdout: '{"frames":1}', stderr: '' }),
      runFfmpeg: async(_command: string, args: string[]) => { await writeFile(args.at(-1)!, 'synthetic encoded output'); return { stdout: '', stderr: '' }; },
    };
    const results = { output: async() => { await writeFile(output, 'created by another writer'); return { ok: true }; } };
    const service = new VisualToolService(toolchain as any, runner as any, files, validation as any, undefined, results as any);
    await expect(service.removeOrBlurBackground(input, { mode: 'remove', output })).rejects.toThrow(/output already exists/i);
    expect(await readFile(output, 'utf8')).toBe('created by another writer');
    expect((await readdir(dir)).some(name => name.includes('.partial-') || name.includes('.segmented-'))).toBe(false);
  });
});
