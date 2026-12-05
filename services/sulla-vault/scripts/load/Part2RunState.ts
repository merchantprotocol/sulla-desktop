// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { StreamCall } from './DesktopStreamClient.js';

/** Mutable state of one Part 2 run: recorded acceptance failures, the safe event log and abortable streams. */
export class Part2RunState {
  readonly assertionFailures: string[] = [];
  readonly eventLog: string[] = [];
  private readonly activeCalls: StreamCall[] = [];
  private abortedBySignal = false;

  get aborted(): boolean { return this.abortedBySignal; }

  fail(message: string): void { this.assertionFailures.push(message); }

  event(name: string): void { this.eventLog.push(`${ new Date().toISOString() } ${ name }`); }

  track(calls: StreamCall[]): void { this.activeCalls.splice(0, this.activeCalls.length, ...calls); }

  untrackAll(): void { this.activeCalls.length = 0; }

  abortActiveCalls(): void { for (const call of this.activeCalls) call.abort(); }

  markAborted(): void {
    this.abortedBySignal = true;
    this.abortActiveCalls();
    this.event('signal-received');
  }

  assertNotAborted(): void {
    if (this.abortedBySignal) throw new Error('Part 2 load harness interrupted by signal');
  }
}
