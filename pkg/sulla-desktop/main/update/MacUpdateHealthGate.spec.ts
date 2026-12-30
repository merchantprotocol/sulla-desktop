// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { MacUpdateHealthGate } from './MacUpdateHealthGate';
import type { UpdateChannelState } from './channelState';

type ReadinessSignal = 'sulla-managed-services-ready' | 'first-run-awaiting-welcome';

class MacUpdateHealthGateHarness {
  readonly events = new EventEmitter();
  readonly result: UpdateChannelState | undefined;
  readonly recordHealthyUpdate = vi.fn(() => this.result);
  readonly onHealthyUpdate = vi.fn();
  readonly logger = { info: vi.fn(), error: vi.fn() };
  readonly gate: MacUpdateHealthGate;

  constructor(platform = 'darwin', result: UpdateChannelState | undefined = MacUpdateHealthGateHarness.completedState()) {
    this.result = result;
    this.gate = new MacUpdateHealthGate({
      platform: () => platform,
      events: this.events,
      recordHealthyUpdate: this.recordHealthyUpdate,
      onHealthyUpdate: this.onHealthyUpdate,
      logger: this.logger,
    });
  }

  static completedState(): UpdateChannelState {
    return {
      version: 1,
      channel: 'lts',
      setBy: 'user',
      setAt: new Date(0).toISOString(),
      lastUpdateResult: {
        previousVersion: '1.8.0',
        newVersion: '1.9.0',
        channel: 'lts',
        completedAt: new Date(0).toISOString(),
        status: 'completed',
      },
    };
  }

  start(): void {
    this.gate.start();
  }

  emit(signal: ReadinessSignal): void {
    this.events.emit(signal);
  }
}

describe('MacUpdateHealthGate', () => {
  // risk: update rollback — loading Welcome while backend startup is deferred must confirm the installed version is healthy.
  it('records a completed update when the first-run Welcome screen is loaded', () => {
    const harness = new MacUpdateHealthGateHarness();
    harness.start();

    harness.emit('first-run-awaiting-welcome');

    expect(harness.recordHealthyUpdate).toHaveBeenCalledTimes(1);
    expect(harness.onHealthyUpdate).toHaveBeenCalledOnce();
    expect(harness.onHealthyUpdate).toHaveBeenCalledWith(harness.result?.lastUpdateResult);
    expect(harness.logger.info).toHaveBeenCalledWith(expect.stringContaining('Welcome'));
  });

  // risk: premature health — without the Welcome signal, the health marker must wait for managed services readiness.
  it('waits for managed services when the Welcome signal has not fired', () => {
    const harness = new MacUpdateHealthGateHarness();
    harness.start();

    expect(harness.recordHealthyUpdate).not.toHaveBeenCalled();
    expect(harness.onHealthyUpdate).not.toHaveBeenCalled();

    harness.emit('sulla-managed-services-ready');

    expect(harness.recordHealthyUpdate).toHaveBeenCalledTimes(1);
    expect(harness.onHealthyUpdate).toHaveBeenCalledOnce();
  });

  // risk: duplicate health side effects — receiving both readiness signals in either order must only publish one handshake.
  it.each([
    ['Welcome first', 'first-run-awaiting-welcome', 'sulla-managed-services-ready'],
    ['services first', 'sulla-managed-services-ready', 'first-run-awaiting-welcome'],
  ] as const)('records exactly once when both signals arrive (%s)', (_order, firstSignal, secondSignal) => {
    const harness = new MacUpdateHealthGateHarness();
    harness.start();

    harness.emit(firstSignal);
    harness.emit(secondSignal);

    expect(harness.recordHealthyUpdate).toHaveBeenCalledTimes(1);
    expect(harness.onHealthyUpdate).toHaveBeenCalledOnce();
  });

  // risk: platform scope — non-macOS startups must not write the macOS update health marker for either signal.
  it('ignores both readiness signals on non-darwin platforms', () => {
    const harness = new MacUpdateHealthGateHarness('linux');
    harness.start();

    harness.emit('first-run-awaiting-welcome');
    harness.emit('sulla-managed-services-ready');

    expect(harness.recordHealthyUpdate).not.toHaveBeenCalled();
    expect(harness.onHealthyUpdate).not.toHaveBeenCalled();
  });

  // risk: false-positive update success — an incomplete update result must not be reported as healthy.
  it('does not publish health when recordHealthyUpdate has no completed result', () => {
    const incompleteState = MacUpdateHealthGateHarness.completedState();
    delete incompleteState.lastUpdateResult?.status;
    const harness = new MacUpdateHealthGateHarness('darwin', incompleteState);
    harness.start();

    harness.emit('first-run-awaiting-welcome');

    expect(harness.recordHealthyUpdate).toHaveBeenCalledTimes(1);
    expect(harness.onHealthyUpdate).not.toHaveBeenCalled();
  });
});
