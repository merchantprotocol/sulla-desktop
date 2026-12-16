// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { State } from '@pkg/backend/backend';
import { GuestMemoryReader } from './GuestMemoryReader';

const MEMINFO = 'MemTotal: 22508712 kB\nMemAvailable: 19935776 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n';

class FakeMeminfoProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly kill = vi.fn();

  constructor() {
    super();
    this.stdout.once('end', () => this.emit('close', 0, null));
    this.stdout.end(MEMINFO);
  }
}

function readerIn(state: State) {
  const spawnProcess = vi.fn(() => new FakeMeminfoProcess());
  const reader = new GuestMemoryReader({
    runtimeBinary: '/runtime',
    backendState:  () => state,
    runtimePid:    () => 4242,
    spawnProcess:  spawnProcess as never,
  });

  return { reader, spawnProcess };
}

describe('GuestMemoryReader backend state', () => {
  // The Sulla runtime sits in DISABLED (Kubernetes off) for its whole healthy life.
  it.each([State.DISABLED, State.STARTED])('reads guest memory while the backend is %s', async(state) => {
    const { reader } = readerIn(state);

    await expect(reader.readGuestMemory()).resolves.toMatchObject({
      status: 'available', ageMs: 0, availableBytes: 19935776 * 1024,
    });
  });

  it.each([State.STOPPED, State.STARTING, State.STOPPING, State.ERROR])('does not probe the guest while the backend is %s', async(state) => {
    const { reader, spawnProcess } = readerIn(state);

    await expect(reader.readGuestMemory()).resolves.toEqual({ status: 'unavailable', reason: 'backend_not_started' });
    expect(spawnProcess).not.toHaveBeenCalled();
  });
});
