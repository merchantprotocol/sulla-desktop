// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import {
  A2aWakeAssertionService,
  type A2aPowerSaveBlockerAdapter,
  type A2aWakeAssertionSettings,
} from './A2aWakeAssertionService';

class FakePowerSaveBlocker implements A2aPowerSaveBlockerAdapter {
  readonly startedTypes: string[] = [];
  readonly stoppedIds: number[] = [];
  private readonly active = new Set<number>();
  private nextId = 1;

  start(type: 'prevent-app-suspension'): number {
    const id = this.nextId++;
    this.startedTypes.push(type);
    this.active.add(id);
    return id;
  }

  isStarted(id: number): boolean { return this.active.has(id) }

  stop(id: number): void {
    this.stoppedIds.push(id);
    this.active.delete(id);
  }
}

class FakeSettings implements A2aWakeAssertionSettings {
  enabled = true;
  readonly writes: boolean[] = [];
  async read(): Promise<boolean> { return this.enabled }
  async write(enabled: boolean): Promise<void> { this.enabled = enabled; this.writes.push(enabled) }
}

function setup() {
  const power = new FakePowerSaveBlocker();
  const settings = new FakeSettings();
  const lines: string[] = [];
  const service = new A2aWakeAssertionService(power, settings, { log: line => lines.push(line) });
  return { power, settings, lines, service };
}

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
});
