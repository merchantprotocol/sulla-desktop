// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type A2aWakeTrigger = 'resume' | 'unlock-screen' | 'online';

export interface A2aWakeCatchUpEventSource {
  on(event: 'online', listener: (trigger?: A2aWakeTrigger) => void): unknown;
  removeListener(event: 'online', listener: (trigger?: A2aWakeTrigger) => void): unknown;
}

export interface A2aWakeCatchUpRuntime {
  wakeCatchUp(trigger: A2aWakeTrigger): Promise<void>;
}

/** Bridges the already-debounced power/network resume signal to the shared A2A runtime. */
export class A2aWakeCatchUpService {
  private started = false;
  private readonly onOnline = (trigger?: A2aWakeTrigger): void => {
    void this.runtime.wakeCatchUp(trigger ?? 'online');
  };

  constructor(
    private readonly events: A2aWakeCatchUpEventSource,
    private readonly runtime: A2aWakeCatchUpRuntime,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.events.on('online', this.onOnline);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.events.removeListener('online', this.onOnline);
  }
}
