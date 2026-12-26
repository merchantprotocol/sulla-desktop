// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  default: {
    app:          { isReady: () => false, whenReady: () => new Promise<void>(() => undefined) },
    powerMonitor: { on: () => { throw new Error('powerMonitor touched before app ready') } },
  },
}));
vi.mock('@pkg/main/diagnostics/installEarlyWriteMonitor', () => ({
  resourceRecorderHolder: { getGuestMemoryReader: () => null },
}));
vi.mock('@pkg/main/eventLoopLagMonitor', () => ({
  eventLoopLagMonitor: { onSystemSleep: vi.fn() },
}));

import { getWakeAdmission } from './WakeAdmissionRuntime';

// Story: A chat started while the app is still launching waits in the gate instead of failing
// Asked: 2026-12-23 · Source: wake-safeguards REVISION-2 R1/R3 + Opus review fix (admission awaits app readiness)
// Catches: getWakeAdmission throwing (and the chat showing an error) when called before Electron app ready
describe('getWakeAdmission before the app is ready', () => {
  it('returns a usable gate and never throws, and starts run through it', async() => {
    let gate: ReturnType<typeof getWakeAdmission> | undefined;
    expect(() => { gate = getWakeAdmission() }).not.toThrow();
    let started = false;
    await gate!.admitStart({ kind: 'container', priority: 'human' }, async() => { started = true });
    expect(started).toBe(true);
    expect(getWakeAdmission()).toBe(gate);
  });
});
