// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchForDeadRun } from '../../../services/RunActivity';

describe('dead-run watcher compatibility surface', () => {
  afterEach(() => vi.restoreAllMocks());

  it('does not schedule a silence timer or stop a live worker', () => {
    // risk: an inactive-looking but still-running worker is terminated by silence alone.
    const interval = vi.spyOn(globalThis, 'setInterval');
    const onDead = vi.fn();
    const stop = watchForDeadRun('long-running-job', onDead, async() => false, {
      createdAt: 0,
      hasCheckin: async() => false,
    });

    expect(interval).not.toHaveBeenCalled();
    expect(onDead).not.toHaveBeenCalled();
    stop();
    expect(onDead).not.toHaveBeenCalled();
  });
});
