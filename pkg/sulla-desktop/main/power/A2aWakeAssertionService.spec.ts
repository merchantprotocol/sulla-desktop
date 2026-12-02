// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import {
  A2aWakeAssertionIpc,
  A2aWakeAssertionService,
  SullaA2aWakeAssertionSettings,
  type A2aPowerSaveBlockerAdapter,
  type A2aWakeAssertionSettings,
} from './A2aWakeAssertionService';

class FakePowerSaveBlocker implements A2aPowerSaveBlockerAdapter {
  readonly startedTypes: string[] = [];
  readonly stoppedIds: number[] = [];
  private readonly active = new Set<number>();
  private nextId = 1;
  failStops = 0;

  start(type: 'prevent-app-suspension'): number {
    const id = this.nextId++;
    this.startedTypes.push(type);
    this.active.add(id);
    return id;
  }

  isStarted(id: number): boolean { return this.active.has(id) }

  stop(id: number): void {
    this.stoppedIds.push(id);
    if (this.failStops > 0) {
      this.failStops--;
      throw new Error('stop failed');
    }
    this.active.delete(id);
  }
}

class FakeSettings implements A2aWakeAssertionSettings {
  enabled = true;
  ready = true;
  reads = 0;
  readonly writes: boolean[] = [];
  isReady(): boolean { return this.ready }
  async read(): Promise<boolean> { this.reads++; return this.enabled }
  async write(enabled: boolean): Promise<void> { this.enabled = enabled; this.writes.push(enabled) }
}

function setup() {
  const power = new FakePowerSaveBlocker();
  const settings = new FakeSettings();
  const lines: string[] = [];
  const service = new A2aWakeAssertionService(power, settings, {
    log: line => lines.push(line),
    warn: (...args) => lines.push(args.join(' ')),
  });
  return { power, settings, lines, service };
}

describe('SullaA2aWakeAssertionSettings', () => {
  it('defaults missing settings to enabled for existing installs', async() => { // risk: delivery availability; an upgrade without the new key must keep inbound listeners awake
    const model = {
      ready: true,
      get: vi.fn(async(_property: string, _fallback?: unknown) => undefined),
      set: vi.fn(async() => undefined),
    };
    const settings = new SullaA2aWakeAssertionSettings(model);

    await expect(settings.read()).resolves.toBe(true);
    expect(model.get).toHaveBeenCalledWith(SullaA2aWakeAssertionSettings.KEY, true);
  });
});

describe('A2aWakeAssertionService', () => {
  it('acquires the idle-sleep blocker when the first registration becomes active', async() => { // risk: delivery availability; the Mac must not idle-sleep before it can answer an inbound A2A message
    const { power, lines, service } = setup();
    await service.start();
    service.setRegistrationCount(1);

    expect(power.startedTypes).toEqual(['prevent-app-suspension']);
    expect(service.status()).toEqual({ enabled: true, holding: true });
    expect(lines).toEqual(['[A2A] Holding wake assertion (1 registrations)']);
  });

  it('releases the blocker when active registrations drop to zero', async() => { // risk: power consumption; a device without active listeners must not keep the system awake
    const { power, lines, service } = setup();
    await service.start();
    service.setRegistrationCount(1);
    service.setRegistrationCount(0);

    expect(power.stoppedIds).toEqual([1]);
    expect(service.status().holding).toBe(false);
    expect(lines.at(-1)).toBe('[A2A] Released wake assertion (no registrations)');
  });

  it('releases the blocker immediately when the setting is turned off', async() => { // risk: user control; disabling the setting must stop holding the Mac awake without restarting the listener
    const { power, lines, service } = setup();
    await service.start();
    service.setRegistrationCount(1);
    await service.setEnabled(false);

    expect(power.stoppedIds).toEqual([1]);
    expect(service.status()).toEqual({ enabled: false, holding: false });
    expect(lines.at(-1)).toBe('[A2A] Released wake assertion (setting off)');
  });

  it('re-acquires the blocker when the setting is turned back on', async() => { // risk: delivery availability; re-enabling must restore the user's wake protection immediately
    const { power, service } = setup();
    await service.start();
    service.setRegistrationCount(1);

    await service.setEnabled(false);
    await service.setEnabled(true);

    expect(power.startedTypes).toEqual(['prevent-app-suspension', 'prevent-app-suspension']);
    expect(power.stoppedIds).toEqual([1]);
    expect(service.status()).toEqual({ enabled: true, holding: true });
  });

  it('re-reads a setting read before the settings database becomes ready', async() => { // risk: user control; startup defaults must not override the stored preference after bootstrap
    const { power, settings, service } = setup();
    settings.ready = false;
    settings.enabled = false;
    await service.start();
    service.setRegistrationCount(1);

    settings.enabled = true;
    settings.ready = true;
    await service.refreshSetting();

    expect(settings.reads).toBe(2);
    expect(service.status()).toEqual({ enabled: true, holding: true });
    expect(power.startedTypes).toEqual(['prevent-app-suspension']);
  });

  it('releases with a listeners-stopped reason', async() => { // risk: power consumption; sign-out must release the process assertion
    const { power, lines, service } = setup();
    await service.start();
    service.setRegistrationCount(1);

    service.stop();

    expect(power.stoppedIds).toEqual([1]);
    expect(service.status().holding).toBe(false);
    expect(lines.at(-1)).toBe('[A2A] Released wake assertion (listeners stopped)');
  });

  it('logs a failed release and retries it on the next lifecycle event', async() => { // risk: power consumption; a transient Electron failure must not strand the assertion forever
    const { power, lines, service } = setup();
    await service.start();
    service.setRegistrationCount(1);
    power.failStops = 1;

    await service.setEnabled(false);
    expect(service.status()).toEqual({ enabled: false, holding: true });
    expect(lines.at(-1)).toBe('[A2A] Could not release wake assertion: stop failed');

    service.setRegistrationCount(0);
    expect(power.stoppedIds).toEqual([1, 1]);
    expect(service.status().holding).toBe(false);
    expect(lines.at(-1)).toBe('[A2A] Released wake assertion (no registrations)');
  });

  it('never double-acquires and reports registration-count changes while held', async() => { // risk: power usage; registration updates must not stack blockers or leave stale listener counts
    const { power, lines, service } = setup();
    await service.start();
    service.setRegistrationCount(1);
    service.setRegistrationCount(1);
    service.setRegistrationCount(2);

    expect(power.startedTypes).toEqual(['prevent-app-suspension']);
    expect(lines).toEqual([
      '[A2A] Holding wake assertion (1 registrations)',
      '[A2A] Holding wake assertion (2 registrations)',
    ]);
  });

  it('rejects a non-boolean IPC preference value', async() => { // risk: user control; malformed renderer input must not silently change the persisted wake preference
    const service = { setEnabled: vi.fn(async() => undefined), status: vi.fn(() => ({ enabled: true, holding: false })) };
    const handlers = new Map<string, (...args: any[]) => unknown>();
    new A2aWakeAssertionIpc(service).register({ handle: (channel, handler) => handlers.set(channel, handler) });

    await expect(Promise.resolve(handlers.get('sulla-a2a-wake-assertion:set-enabled')!({}, 'false')))
      .rejects.toThrow('enabled must be a boolean');
    expect(service.setEnabled).not.toHaveBeenCalled();
  });
});
