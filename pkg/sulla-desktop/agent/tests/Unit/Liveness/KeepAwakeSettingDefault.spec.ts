// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(), set: vi.fn() } }));
vi.mock('@pkg/main/cloud/cloudSettings', () => ({ getCloudPreferences: vi.fn(), onCloudPreferencesChanged: vi.fn() }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ startCaffeinate: vi.fn(), stopCaffeinate: vi.fn() }));

import { PmsetBatteryPresenceDetector, type PowerCommandRunner } from '@pkg/main/power/BatteryPresenceDetector';
import { SullaKeepAwakeSettingStore } from '@pkg/main/power/RemoteAccessKeepAwake';

const IMAC_PMSET = "Now drawing from 'AC Power'\n";
const MACBOOK_PMSET = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234567)\t100%; charged; 0:00 remaining present: true\n";

class MemorySettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> { return this.values.has(property) ? this.values.get(property) : defaultValue }
  async set(property: string, value: unknown): Promise<void> { this.values.set(property, value) }
}

class FakeRunner implements PowerCommandRunner {
  calls = 0;
  constructor(private readonly result: string | Error) {}
  async run(): Promise<string> {
    this.calls++;
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

function store(runnerResult: string | Error, platform: NodeJS.Platform = 'darwin') {
  const settings = new MemorySettings();
  const runner = new FakeRunner(runnerResult);
  return { settings, runner, store: new SullaKeepAwakeSettingStore(settings, new PmsetBatteryPresenceDetector(runner, platform)) };
}

describe('Keep this Mac awake for remote access: default by battery presence', () => {
  it('defaults ON for a Mac with no battery (iMac, Mac mini, Mac Studio)', async() => {
    // risk: availability — unattended desktops must stay reachable without the human finding the setting.
    expect(await store(IMAC_PMSET).store.read()).toBe(true);
  });

  it('defaults OFF for a laptop', async() => {
    // risk: power — a MacBook is never kept awake unless its human opted in.
    expect(await store(MACBOOK_PMSET).store.read()).toBe(false);
  });

  it('defaults OFF when battery detection fails or is unrecognised', async() => {
    // risk: power — unknown hardware falls back to the safe choice.
    expect(await store(new Error('pmset timed out')).store.read()).toBe(false);
    expect(await store('').store.read()).toBe(false);
    expect(await store(IMAC_PMSET, 'linux').store.read()).toBe(false);
  });

  it('never overrides a value the human saved', async() => {
    // risk: consent — an explicit OFF on a desktop (or ON on a laptop) is respected.
    const desktop = store(IMAC_PMSET);
    await desktop.store.write(false);
    expect(await desktop.store.read()).toBe(false);
    expect(desktop.runner.calls).toBe(0);

    const laptop = store(MACBOOK_PMSET);
    laptop.settings.values.set(SullaKeepAwakeSettingStore.KEY, 'true');
    expect(await laptop.store.read()).toBe(true);
    expect(laptop.runner.calls).toBe(0);
  });
});
