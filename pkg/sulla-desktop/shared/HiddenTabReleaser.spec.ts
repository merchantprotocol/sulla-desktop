// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';
import { HiddenTabReleaser, type HiddenTabReleaseClock } from './HiddenTabReleaser';

class FakeClock implements HiddenTabReleaseClock {
  at = 0;
  private next = 0;
  private timers = new Map<number, { at: number; callback: () => void }>();
  now(): number { return this.at; }
  setTimeout(callback: () => void, delayMs: number): number {
    const id = ++this.next;
    this.timers.set(id, { at: this.at + delayMs, callback });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers.delete(handle as number); }
  advance(ms: number): void {
    this.at += ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.at).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) return;
      this.timers.delete(due[0]);
      due[1].callback();
    }
  }
}

describe('HiddenTabReleaser', () => {
  // Story: Jonathon can leave chats in the background without losing an active tab, while idle hidden tabs release memory after ten minutes
  // Asked: 2026-12-10 · Source: ACCEPTANCE-wake-load.md W3 and epic brief S3
  // Catches: a shown or busy tab being released, or an idle hidden tab never releasing after its uninterrupted timeout
  it('releases only a continuously hidden safe tab and retries while it is busy', () => {
    const clock = new FakeClock();
    const hidden = new Set(['idle', 'busy', 'shown']);
    const busy = new Set(['busy']);
    const release = vi.fn();
    const releaser = new HiddenTabReleaser(clock, {
      isHidden: id => hidden.has(id),
      canRelease: id => !busy.has(id),
      release,
    });

    releaser.hide('idle');
    releaser.hide('busy');
    releaser.hide('shown');
    clock.advance(9 * 60_000);
    releaser.show('shown');
    hidden.delete('shown');
    clock.advance(60_000);

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith('idle');

    busy.delete('busy');
    clock.advance(30_000);
    expect(release).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenLastCalledWith('busy');
  });
});
