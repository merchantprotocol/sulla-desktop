// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { acquireWhenReady } from '../../../services/ContainerLifecycleRecovery';

describe('acquireWhenReady', () => {
  afterEach(() => vi.useRealTimers());

  it('preserves the full retry budget after a long container-slot queue wait', async() => {
    // risk: readiness — a long disk/cap wait must not consume the launch retry budget.
    vi.useFakeTimers();
    const startedAt = Date.now();
    const onWaiting = vi.fn();
    const acquire = vi.fn(async(onQueueWait?: (durationMs: number) => void) => {
      if (acquire.mock.calls.length === 1) {
        vi.setSystemTime(startedAt + 10 * 60_000);
        onQueueWait?.(10 * 60_000);
        throw Object.assign(new Error('Assistant still starting'), {
          name: 'AgentLaunchError', retryable: true, detail: 'temporary provider setup failure',
        });
      }
      return 'ready';
    });
    const ready = acquireWhenReady(acquire, onWaiting);

    await vi.advanceTimersByTimeAsync(0);
    expect(onWaiting).toHaveBeenCalledWith('Assistant still starting - retrying…');
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(ready).resolves.toBe('ready');
    expect(acquire).toHaveBeenCalledTimes(2);
  });
});
