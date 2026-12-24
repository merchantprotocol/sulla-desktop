// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ default: {} }));
vi.mock('@pkg/main/diagnostics/installEarlyWriteMonitor', () => ({
  resourceRecorderHolder: { getGuestMemoryReader: () => null },
}));
vi.mock('@pkg/main/eventLoopLagMonitor', () => ({
  eventLoopLagMonitor: { onSystemSleep: vi.fn() },
}));

import { WakeAdmissionRuntime } from './WakeAdmissionRuntime';

describe('WakeAdmissionRuntime shutdown lifecycle', () => {
  // Story: Jonathon can cancel an attempted app quit without permanently disabling later agent starts
  // Asked: 2026-12-22 · Source: wake-safeguards break-it review follow-up
  // Catches: disposing admission during cancellable before-quit instead of the real shutdown path
  it('keeps admission usable until the real shutdown path explicitly disposes it', async() => {
    const runtime = new WakeAdmissionRuntime({
      powerMonitor: { on: vi.fn() },
      guestMemoryReaderHolder: { getGuestMemoryReader: () => null },
      now: () => 0,
    });
    const admission = runtime.getAdmission();

    let starts = 0;
    await admission.admitStart({ kind: 'container' }, async() => { starts++ });
    expect(starts).toBe(1);

    runtime.dispose();
    await expect(admission.admitStart({ kind: 'container' }, async() => undefined)).rejects.toThrow('disposed');
  });

  // Story: Jonathon's Linux-style VM backend starts work when no guest PID memory reader can exist
  // Asked: 2026-12-22 · Source: wake-safeguards break-it review follow-up
  // Catches: runtime_pid_unavailable failing to map to not_applicable and deadlocking Linux starts
  it('admits when the runtime PID memory reader is unavailable', async() => {
    const runtime = new WakeAdmissionRuntime({
      powerMonitor: { on: vi.fn() },
      guestMemoryReaderHolder: {
        getGuestMemoryReader: () => ({
          readGuestMemory: async() => ({ status: 'unavailable', reason: 'runtime_pid_unavailable' }),
          invalidateGuestMemory: vi.fn(),
        }) as never,
      },
      now: () => 0,
    });
    const admission = runtime.getAdmission();

    let starts = 0;
    await admission.admitStart({ kind: 'model-cli' }, async() => { starts++ });
    expect(starts).toBe(1);
    expect(admission.status().waitingFor).toBeUndefined();
  });
});
