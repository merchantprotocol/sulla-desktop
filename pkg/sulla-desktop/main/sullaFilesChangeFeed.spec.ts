// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, expect, it, vi } from 'vitest';

import { FilesChangeFeed } from './sullaFilesChangeFeed';

afterEach(() => vi.useRealTimers());

// Story: Idle Files journal delivery uses one serial 25-second long poll and stops cleanly
// Asked: 2026-12-23 · Source: PR #4411 A12 scenarios 6 and 7
// Catches: one-second journal polling, overlapping requests, or a parked request surviving shutdown
it('makes about twelve serial journal reads in five idle minutes and aborts the parked read on stop', async() => {
  vi.useFakeTimers();
  let active = 0;
  let maxActive = 0;
  const signals:AbortSignal[] = [];
  const read = vi.fn(async(after:string, head:boolean, signal?:AbortSignal) => {
    active++;
    maxActive = Math.max(maxActive, active);
    if (signal) signals.push(signal);
    if (head) { active--; return { seq:'0', paths:[], fileIds:[], more:false } }
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 25_000);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once:true });
      });
      return { seq:after, paths:[], fileIds:[], more:false };
    } finally { active-- }
  });
  const changed = vi.fn();
  const feed = new FilesChangeFeed(read, changed);

  await feed.startAndWait();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(read.mock.calls.length).toBeGreaterThanOrEqual(12);
  expect(read.mock.calls.length).toBeLessThanOrEqual(14);
  expect(maxActive).toBe(1);
  expect(changed).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(0);
  feed.stop();
  expect(signals.at(-1)?.aborted).toBe(true);
});


// Story: Files journal polling backs off only when an idle server responds too quickly
// Asked: 2026-12-23 · Source: PR #4433 regression scenario 2
// Catches: a fast empty non-head response spinning immediately, or a parked long-poll paying a second delay
it('backs off a fast empty response but immediately continues after a parked long-poll', async() => {
  vi.useFakeTimers();
  let call = 0;
  const startedAt:number[] = [];
  const read = vi.fn(async(after:string, head:boolean) => {
    call += 1;
    startedAt.push(Date.now());
    if (head || call === 2) return { seq:after, paths:[], fileIds:[], more:false };
    if (call === 3) await new Promise(resolve => setTimeout(resolve, 1_000));
    return { seq:after, paths:[], fileIds:[], more:false };
  });
  const feed = new FilesChangeFeed(read, vi.fn());

  await feed.startAndWait();
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(999);
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(4);
  expect(startedAt[2] - startedAt[1]).toBe(1_000);
  expect(startedAt[3] - startedAt[2]).toBe(1_000);
  feed.stop();
});
