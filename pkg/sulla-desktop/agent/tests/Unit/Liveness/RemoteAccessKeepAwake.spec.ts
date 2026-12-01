// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(), set: vi.fn() } }));
vi.mock('@pkg/main/cloud/cloudSettings', () => ({ getCloudPreferences: vi.fn(), onCloudPreferencesChanged: vi.fn() }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ startCaffeinate: vi.fn(), stopCaffeinate: vi.fn() }));

import { RemoteAccessKeepAwake, RemoteAccessKeepAwakeIpc, type KeepAwakePowerSource, type PowerSourceEvent } from '@pkg/main/power/RemoteAccessKeepAwake';

class FakePower implements KeepAwakePowerSource {
  battery = false;
  readonly listeners = new Map<PowerSourceEvent, () => void>();
  isOnBatteryPower(): boolean { return this.battery }
  on(event: PowerSourceEvent, listener: () => void): void { this.listeners.set(event, listener) }
  removeListener(event: PowerSourceEvent): void { this.listeners.delete(event) }
  emit(event: PowerSourceEvent): void { this.battery = event === 'on-battery'; this.listeners.get(event)?.() }
}

class FakeAssertion {
  readonly events: string[] = [];
  acquire(label: string): void { this.events.push(`acquire:${ label }`) }
  release(label: string): void { this.events.push(`release:${ label }`) }
}

class FakeRemoteAccess {
  listener: ((enabled: boolean) => void) | null = null;
  constructor(public value = true) {}
  async read(): Promise<boolean> { return this.value }
  onChange(listener: (enabled: boolean) => void): () => void { this.listener = listener; return () => { this.listener = null } }
  set(enabled: boolean): void { this.value = enabled; this.listener?.(enabled) }
}

class MemorySetting {
  constructor(public value = false) {}
  async read(): Promise<boolean> { return this.value }
  async write(enabled: boolean): Promise<void> { this.value = enabled }
}

function harness(saved = false, remoteAccessOn = true) {
  const power = new FakePower();
  const assertion = new FakeAssertion();
  const setting = new MemorySetting(saved);
  const remoteAccess = new FakeRemoteAccess(remoteAccessOn);
  const keepAwake = new RemoteAccessKeepAwake(power, assertion, setting, { log: () => undefined }, remoteAccess);

  return { power, assertion, setting, remoteAccess, keepAwake };
}

const ACQUIRE = `acquire:${ RemoteAccessKeepAwake.HOLD_LABEL }`;
const RELEASE = `release:${ RemoteAccessKeepAwake.HOLD_LABEL }`;

describe('RemoteAccessKeepAwake', () => {
  it('never keeps the Mac awake while the setting is off (the default)', async() => {
    // risk: irreversible side effect — a default-on hold would stop every signed-in Mac on AC from ever sleeping.
    const { assertion, keepAwake } = harness();

    await keepAwake.start();
    keepAwake.relayConnected('relay-1');

    expect(assertion.events).toEqual([]);
    expect(keepAwake.holding).toBe(false);
  });

  it('holds only while enabled, on AC and relay-connected, releasing on battery, disconnect and opt-out', async() => {
    // risk: power — the assertion must follow every transition exactly once, or it leaks (Mac never sleeps) or drops (phone sends stall 50-70 s).
    const { power, assertion, setting, keepAwake } = harness(true);

    await keepAwake.start();
    expect(assertion.events).toEqual([]);

    keepAwake.relayConnected('relay-1');
    keepAwake.relayConnected('relay-1');
    expect(assertion.events).toEqual([ACQUIRE]);

    power.emit('on-battery');
    expect(assertion.events).toEqual([ACQUIRE, RELEASE]);
    power.emit('on-ac');
    expect(assertion.events).toEqual([ACQUIRE, RELEASE, ACQUIRE]);

    keepAwake.relayDisconnected('relay-1');
    expect(assertion.events).toEqual([ACQUIRE, RELEASE, ACQUIRE, RELEASE]);
    keepAwake.relayConnected('relay-2');
    expect(assertion.events.at(-1)).toBe(ACQUIRE);

    await keepAwake.setEnabled(false);
    expect(assertion.events.at(-1)).toBe(RELEASE);
    expect(setting.value).toBe(false);
    expect(keepAwake.holding).toBe(false);
  });

  it('releases when Cloud remote access is turned off while the paired relay stays connected, and re-holds when it comes back', async() => {
    // risk: power — the relay socket outlives the remote-access switch; a hold tied only to the socket kept the Mac awake with remote access off and the toggle hidden.
    const { assertion, remoteAccess, keepAwake } = harness(true);

    await keepAwake.start();
    keepAwake.relayConnected('relay-1');
    expect(assertion.events).toEqual([ACQUIRE]);

    remoteAccess.set(false);
    expect(assertion.events).toEqual([ACQUIRE, RELEASE]);
    expect(keepAwake.holding).toBe(false);

    remoteAccess.set(true);
    expect(assertion.events).toEqual([ACQUIRE, RELEASE, ACQUIRE]);

    const offAtLaunch = harness(true, false);

    await offAtLaunch.keepAwake.start();
    offAtLaunch.keepAwake.relayConnected('relay-1');
    expect(offAtLaunch.assertion.events).toEqual([]);
    keepAwake.stop();
    expect(remoteAccess.listener).toBeNull();
  });

  it('starts without a hold on battery and stops following power events after stop()', async() => {
    // risk: power — a laptop unplugged at launch must not hold, and a stopped service must release.
    const { power, assertion, keepAwake } = harness(true);

    power.battery = true;
    await keepAwake.start();
    keepAwake.relayConnected('relay-1');
    expect(assertion.events).toEqual([]);

    power.emit('on-ac');
    expect(assertion.events).toEqual([ACQUIRE]);
    keepAwake.stop();
    expect(assertion.events).toEqual([ACQUIRE, RELEASE]);
    expect(power.listeners.size).toBe(0);
  });

  it('IPC saves the human choice and rejects anything that is not a boolean', async() => {
    // risk: permissions — a malformed renderer payload must not flip the power setting.
    const { setting, keepAwake } = harness();
    const handlers = new Map<string, (...args: any[]) => unknown>();

    await keepAwake.start();
    new RemoteAccessKeepAwakeIpc(keepAwake).register({ handle: (channel, handler) => { handlers.set(channel, handler) } });

    await expect(handlers.get('sulla-remote-access:set-keep-awake')?.({}, 'yes')).rejects.toThrow('enabled must be a boolean');
    expect(setting.value).toBe(false);
    await expect(handlers.get('sulla-remote-access:set-keep-awake')?.({}, true)).resolves.toEqual({ enabled: true, holding: false });
    expect(setting.value).toBe(true);
    await expect(handlers.get('sulla-remote-access:get-keep-awake')?.()).resolves.toEqual({ enabled: true, holding: false });
  });
});
