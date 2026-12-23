// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { WakeMemorySnapshot } from '@pkg/backend/sullaRuntime/GuestMemoryReader';
import { ResourceRecorder } from './ResourceRecorder';

const temporaryDirectories:string[] = [];

async function settle():Promise<void> {
  for (let index = 0; index < 30; index++) await Promise.resolve();
}

function makeRecorder() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-wake-recorder-'));
  temporaryDirectories.push(root);
  const power = new EventEmitter();
  // Electron's PowerMonitor narrows `on` to its named events; the fixture emits those same events.
  const powerMonitor = power as unknown as ConstructorParameters<typeof ResourceRecorder>[1];
  let now = Date.parse('2026-12-15T01:59:42.000Z');
  const recorder = new ResourceRecorder(
    { getAppMetrics: () => [] },
    powerMonitor,
    root,
    () => path.join(root, 'runtime'),
    () => path.join(root, 'user-data'),
    path.join(root, 'cache'),
    { getAllWebContents: () => [] },
    () => null,
    { freemem: () => 900_000_000, totalmem: () => 2_000_000_000, loadavg: () => [1, 1, 1] },
    {
      pid: 123,
      platform: 'linux',
      memoryUsage: () => ({ rss: 1, heapTotal: 1, heapUsed: 1, external: 0, arrayBuffers: 0 }),
      resourceUsage: () => ({ fsRead: 0, fsWrite: 0 }),
    },
    fs,
    // Host probes (vm_stat, sysctl) report unavailable at once; a callback that never fires would hang every sample.
    vi.fn((_command:string, _args:string[], _options:unknown, callback:(error:Error | null, stdout:string) => void) => {
      callback(new Error('probe unavailable in spec'), '');
    }) as never,
    () => now,
    { sample: async() => ({ fileCount: 0, bytes: 0, allocatedBytes: 0, truncated: false }) } as never,
  );
  const records = () => fs.readFileSync(path.join(root, 'recorder', 'resource-recorder.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { recorder, power, records, advance: (milliseconds:number) => { now += milliseconds }, now: () => now };
}

afterEach(() => {
  vi.useRealTimers();
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('ResourceRecorder wake-memory boundaries', () => {
  // Story: Jonathon can identify the memory consumer for three minutes after resume or unlock even when only guest memory is available
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W4
  // Catches: dropping a useful guest-memory observation merely because the independent host top-process probe is unavailable
  it('records guest-only wake memory after resume', async() => {
    const { recorder, power, records, advance } = makeRecorder();
    const snapshot:WakeMemorySnapshot = {
      guestMemory: { status: 'available', ageMs: 0, totalBytes: 2_000, availableBytes: 750, usedBytes: 1_250, swapTotalBytes: 500, swapFreeBytes: 100, swapUsedBytes: 400 },
      hostTopProcesses: { status: 'unavailable', reason: 'host_probe_failed', processes: [] },
    };
    const read = vi.fn(async() => snapshot);
    recorder.setGuestMemoryReaderGetter(() => ({ read, invalidateGuestMemory: vi.fn() }) as never);
    recorder.start();
    await settle();

    advance(1_000);
    power.emit('resume');
    await settle();
    recorder.stop();

    const wakeSample = records().find(record => record.event === 'sample' && record.trigger === 'resume');
    expect(read).toHaveBeenCalledOnce();
    expect(wakeSample?.wakeMemory).toEqual(snapshot);
  });

  // Story: Jonathon's recorder cancels obsolete wake probes at suspend and shutdown so stale generations cannot consume resources or be logged
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W4 and break-it charter
  // Catches: a guest/host probe surviving immediate re-sleep or recorder stop and later writing a stale wake observation
  it('aborts an in-flight wake probe on immediate re-sleep and omits its stale result', async() => {
    const { recorder, power, records, advance } = makeRecorder();
    let signal:AbortSignal | undefined;
    let resolveRead!:(value:WakeMemorySnapshot) => void;
    const read = vi.fn((received?:AbortSignal) => {
      signal = received;
      return new Promise<WakeMemorySnapshot>(resolve => { resolveRead = resolve });
    });
    recorder.setGuestMemoryReaderGetter(() => ({ read, invalidateGuestMemory: vi.fn() }) as never);
    recorder.start();
    await settle();

    advance(1_000);
    power.emit('resume');
    await settle();
    expect(signal?.aborted).toBe(false);

    power.emit('suspend');
    expect(signal?.aborted).toBe(true);
    resolveRead({
      guestMemory: { status: 'available', ageMs: 0, totalBytes: 2_000, availableBytes: 750, usedBytes: 1_250, swapTotalBytes: 500, swapFreeBytes: 100, swapUsedBytes: 400 },
      hostTopProcesses: { status: 'available', processes: [{ pid: 1, rssBytes: 900, executable: 'synthetic' }] },
    });
    await settle();
    recorder.stop();

    expect(records().filter(record => record.event === 'sample' && record.trigger === 'resume' && record.wakeMemory)).toEqual([]);
  });

  // Story: Jonathon gets a three-minute post-wake memory report that identifies the largest consumers, then probing stops
  // Asked: 2026-12-22 · Source: Memory/sulla/wake-safeguards/ACCEPTANCE.md W4
  // Catches: wake-memory probes ending early, continuing beyond three minutes, or omitting the process names needed to find the memory hog
  it('samples wake memory for three minutes, reports top consumers, then stops probing', async() => {
    vi.useFakeTimers();
    const { recorder, power, records, advance, now } = makeRecorder();
    const sampleTimes:number[] = [];
    const read = vi.fn(async() => {
      sampleTimes.push(now());
      return {
        guestMemory: { status: 'available' as const, ageMs: 0, totalBytes: 4_000, availableBytes: 1_000, usedBytes: 3_000, swapTotalBytes: 0, swapFreeBytes: 0, swapUsedBytes: 0 },
        hostTopProcesses: {
          status: 'available' as const,
          processes: [
            { pid: 22, rssBytes: 2_000, executable: 'largest-worker' },
            { pid: 11, rssBytes: 1_000, executable: 'smaller-worker' },
          ],
        },
      };
    });
    recorder.setGuestMemoryReaderGetter(() => ({ read, invalidateGuestMemory: vi.fn() }) as never);
    recorder.start();
    await settle();

    advance(1_000);
    power.emit('resume');
    await settle();
    const resumedAt = now();
    const callsAtResume = read.mock.calls.length;

    for (let elapsed = 0; elapsed < 175_000; elapsed += 5_000) {
      advance(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    expect(read.mock.calls.length).toBeGreaterThan(callsAtResume);
    expect(sampleTimes.at(-1)).toBeGreaterThanOrEqual(resumedAt + 170_000);
    expect(sampleTimes.at(-1)).toBeLessThanOrEqual(resumedAt + 180_000);
    const callsInsideWindow = read.mock.calls.length;

    advance(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    recorder.stop();

    expect(read).toHaveBeenCalledTimes(callsInsideWindow);
    const wakeReports = records().filter(record => record.event === 'sample' && record.wakeMemory);
    expect(wakeReports.length).toBeGreaterThan(0);
    expect(wakeReports[0]?.wakeMemory.hostTopProcesses.processes.map((process:{ executable:string }) => process.executable))
      .toEqual(['largest-worker', 'smaller-worker']);
  });

});
