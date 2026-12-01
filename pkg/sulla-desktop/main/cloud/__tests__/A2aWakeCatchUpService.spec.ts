// SPDX-License-Identifier: GPL-2.0-or-later
import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { A2aWakeCatchUpService, type A2aWakeTrigger } from '../A2aWakeCatchUpService';
import { NETWORK_POLL_MS, NETWORK_RESUME_DEBOUNCE_MS, NetworkResumeMonitor } from '../networkResumeMonitor';

class FakeClock {
  private now = 0;
  private timers: Array<{ id: number; at: number; fn: () => void; every?: number }> = [];
  private nextId = 1;
  setTimeout(fn: () => void, ms: number): number { return this.add({ fn, at: this.now + ms }) }
  setInterval(fn: () => void, ms: number): number { return this.add({ fn, at: this.now + ms, every: ms }) }
  clearTimeout(id: unknown): void { this.timers = this.timers.filter(timer => timer.id !== id) }
  clearInterval(id: unknown): void { this.clearTimeout(id) }
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = this.timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.now = due.at;
      if (due.every) due.at += due.every;
      else this.timers = this.timers.filter(timer => timer.id !== due.id);
      due.fn();
    }
    this.now = end;
  }
  private add(timer: { fn: () => void; at: number; every?: number }): number {
    const id = this.nextId++;
    this.timers.push({ id, ...timer });
    return id;
  }
}

class FakePower extends EventEmitter {
  on(event: 'resume' | 'unlock-screen', listener: () => void): this { return super.on(event, listener) }
  removeListener(event: 'resume' | 'unlock-screen', listener: () => void): this { return super.removeListener(event, listener) }
}

function setup() {
  const clock = new FakeClock();
  const power = new FakePower();
  let online = true;
  const monitor = new NetworkResumeMonitor({ power, net: { isOnline: () => online }, clock });
  const wakeCatchUp = vi.fn(async(_trigger: A2aWakeTrigger) => undefined);
  const service = new A2aWakeCatchUpService(monitor, { wakeCatchUp });
  monitor.start();
  service.start();
  return {
    clock, power, monitor, service, wakeCatchUp,
    setOnline: (value: boolean) => { online = value },
    stop: () => { service.stop(); monitor.stop() },
  };
}

describe('A2aWakeCatchUpService', () => {
  it.each(['resume', 'unlock-screen'] as const)('runs one debounced catch-up for %s', (trigger) => { // risk: inbound delivery; resume and screen unlock must promptly drain queued agent messages
    const { clock, power, wakeCatchUp, stop } = setup();
    try {
      power.emit(trigger);
      clock.advance(NETWORK_RESUME_DEBOUNCE_MS - 1);
      expect(wakeCatchUp).not.toHaveBeenCalled();
      clock.advance(1);

      expect(wakeCatchUp).toHaveBeenCalledTimes(1);
      expect(wakeCatchUp).toHaveBeenCalledWith(trigger);
    } finally { stop() }
  });

  it('runs one debounced catch-up when connectivity returns', () => { // risk: availability; an agent DM received while offline must be caught up immediately after reconnect
    const { clock, setOnline, wakeCatchUp, stop } = setup();
    try {
      setOnline(false);
      clock.advance(NETWORK_POLL_MS);
      setOnline(true);
      clock.advance(NETWORK_POLL_MS);
      clock.advance(NETWORK_RESUME_DEBOUNCE_MS);

      expect(wakeCatchUp).toHaveBeenCalledTimes(1);
      expect(wakeCatchUp).toHaveBeenCalledWith('online');
    } finally { stop() }
  });

  it('coalesces a resume, unlock and resume burst into one catch-up', () => { // risk: availability; a wake storm must not create concurrent Cloud catch-up passes
    const { clock, power, wakeCatchUp, stop } = setup();
    try {
      power.emit('resume');
      clock.advance(1_000);
      power.emit('unlock-screen');
      clock.advance(1_000);
      power.emit('resume');
      clock.advance(NETWORK_RESUME_DEBOUNCE_MS);

      expect(wakeCatchUp).toHaveBeenCalledTimes(1);
      expect(wakeCatchUp).toHaveBeenCalledWith('resume');
    } finally { stop() }
  });

  it('unsubscribes cleanly when stopped', () => {
    const { clock, power, service, wakeCatchUp, stop } = setup();
    try {
      service.stop();
      service.stop();
      power.emit('resume');
      clock.advance(NETWORK_RESUME_DEBOUNCE_MS + NETWORK_POLL_MS);

      expect(wakeCatchUp).not.toHaveBeenCalled();
    } finally { stop() }
  });
});
