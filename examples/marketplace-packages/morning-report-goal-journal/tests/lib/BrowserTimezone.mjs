// SPDX-License-Identifier: GPL-2.0-or-later
// Puts the test process (and so every JSDOM page's Intl) in a chosen IANA zone, the way
// a user's browser/Electron renderer would be, and restores the previous zone afterwards.
// Node re-reads TZ on assignment, so Intl.DateTimeFormat().resolvedOptions().timeZone follows.
export class BrowserTimezone {
  constructor(zone) {
    this.zone = zone;
    this.previous = undefined;
    this.applied = false;
  }

  apply() {
    if (this.applied) return this;
    this.previous = Object.prototype.hasOwnProperty.call(process.env, 'TZ') ? process.env.TZ : undefined;
    process.env.TZ = this.zone;
    this.applied = true;
    const effective = Intl.DateTimeFormat().resolvedOptions().timeZone;

    if (effective !== this.zone) throw new Error(`could not switch process timezone to ${ this.zone } (got ${ effective })`);

    return this;
  }

  restore() {
    if (!this.applied) return;
    if (this.previous === undefined) delete process.env.TZ;
    else process.env.TZ = this.previous;
    this.applied = false;
  }

  /** What index.html should print for an instant in this zone (same options as PtCalendarClock.formatTime). */
  formatTime(ms, zone = this.zone) {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(ms));
  }

  /** Same options as PtCalendarClock.formatDateHeader. */
  formatDateHeader(ms, zone = this.zone) {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(ms));
  }

  shortName(ms, zone = this.zone) {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(new Date(ms)).find(p => p.type === 'timeZoneName')?.value ?? '';
  }
}
