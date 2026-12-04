// SPDX-License-Identifier: GPL-2.0-or-later
// Short relative ages ("now", "4m", "2h", "3d") as the built-in drawer shows them.
export class TimeText {
  constructor(clock = () => Date.now()) {
    this.clock = clock;
  }

  /** Accepts an ISO string or epoch ms. Returns '' for missing or unparseable times. */
  age(at) {
    const ms = this.toMs(at);
    if (ms === null) return '';
    const seconds = Math.max(0, Math.round((this.clock() - ms) / 1000));
    if (seconds < 45) return 'now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${ minutes }m`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${ hours }h`;
    return `${ Math.round(hours / 24) }d`;
  }

  toMs(at) {
    if (typeof at === 'number' && Number.isFinite(at)) return at;
    if (typeof at !== 'string' || !at) return null;
    const ms = Date.parse(at);
    return Number.isFinite(ms) ? ms : null;
  }

  /** Newest first by the given field. Does not mutate the input. */
  newestFirst(items, field) {
    return [...items].sort((a, b) => (this.toMs(b[field]) ?? 0) - (this.toMs(a[field]) ?? 0));
  }
}
