// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface ZonedDayRange {
  from: Date;
  to: Date;
}

/**
 * Calendar-day boundaries in a named time zone (default America/Los_Angeles),
 * DST-safe: a "day" is local midnight to local midnight, so it can be 23 or 25 hours.
 */
export class ZonedDayWindows {
  private readonly parts: Intl.DateTimeFormat;

  constructor(readonly timeZone = 'America/Los_Angeles') {
    this.parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  /** Local midnight that starts the day containing `instant`. */
  startOfDay(instant: Date): Date {
    const { year, month, day } = this.localParts(instant);
    const guess = Date.UTC(year, month - 1, day);
    // Re-evaluate the offset at the candidate instant so DST transition days resolve correctly.
    let start = guess - this.offsetMs(new Date(guess));
    start = guess - this.offsetMs(new Date(start));
    return new Date(start);
  }

  today(now: Date): ZonedDayRange {
    return { from: this.startOfDay(now), to: now };
  }

  yesterday(now: Date): ZonedDayRange {
    const todayStart = this.startOfDay(now);
    // Noon-ish of the previous local day is always inside it regardless of DST.
    return { from: this.startOfDay(new Date(todayStart.getTime() - 12 * 60 * 60 * 1000)), to: todayStart };
  }

  private offsetMs(instant: Date): number {
    const p = this.localParts(instant);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
  }

  private localParts(instant: Date): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
    const values: Record<string, number> = {};
    for (const part of this.parts.formatToParts(instant)) {
      if (part.type !== 'literal') values[part.type] = Number(part.value);
    }
    return {
      year: values.year,
      month: values.month,
      day: values.day,
      hour: values.hour === 24 ? 0 : values.hour,
      minute: values.minute,
      second: values.second,
    };
  }
}
