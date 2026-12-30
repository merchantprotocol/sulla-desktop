// SPDX-License-Identifier: GPL-2.0-or-later
// Pins a JSDOM page's wall clock to a chosen instant (time still advances from there), so
// "today" in a page is deterministic regardless of when the harness runs. Only the page
// window's Date is replaced; timers and the Node process clock are untouched.
export class PageClock {
  constructor(nowMs) {
    if (!Number.isFinite(nowMs)) throw new Error(`PageClock needs a finite epoch ms, got ${ nowMs }`);
    this.nowMs = nowMs;
    this.startedAt = Date.now();
  }

  now() {
    return this.nowMs + (Date.now() - this.startedAt);
  }

  install(win) {
    const clock = this;
    const RealDate = win.Date;

    class PinnedDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super(clock.now());
        else super(...args);
      }

      static now() {
        return clock.now();
      }
    }
    win.Date = PinnedDate;
  }
}
