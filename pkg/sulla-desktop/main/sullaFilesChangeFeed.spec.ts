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
