// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Normalizes the calendar-day parts shared by Calendar and Timeline. */
export class SheetDateValue {
  dayKey(iso:string, withTime = false):string | undefined {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return undefined;
    if (!withTime && /^\d{4}-\d{2}-\d{2}/.test(iso)) return iso.slice(0, 10);
    return `${date.getFullYear()}-${this.pad(date.getMonth() + 1)}-${this.pad(date.getDate())}`;
  }

  isoOnDay(dayKey:string, currentIso:string, withTime = false):string | undefined {
    const [year, month, day] = this.parts(dayKey);
    if (year === undefined || month === undefined || day === undefined) return undefined;
    // SheetDbValueCodec's date-only contract is YYYY-MM-DD, not a midnight timestamp.
    if (!withTime) return dayKey;
    const current = new Date(currentIso);
    const target = new Date(year, month - 1, day);
    if (!Number.isNaN(current.getTime())) target.setHours(current.getHours(), current.getMinutes(), current.getSeconds(), current.getMilliseconds());
    return target.toISOString();
  }

  addDays(dayKey:string, amount:number):string {
    const [year, month, day] = this.parts(dayKey);
    if (year === undefined || month === undefined || day === undefined) return dayKey;
    const date = new Date(Date.UTC(year, month - 1, day + amount));
    return `${date.getUTCFullYear()}-${this.pad(date.getUTCMonth() + 1)}-${this.pad(date.getUTCDate())}`;
  }

  daysBetween(startDay:string, endDay:string):number {
    const start = this.utcDate(startDay);
    const end = this.utcDate(endDay);
    if (!start || !end) return 0;
    return Math.round((end.getTime() - start.getTime()) / 86400000);
  }

  private parts(dayKey:string):(number | undefined)[] {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
    if (!match) return [];
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
      ? [year, month, day]
      : [];
  }

  private utcDate(dayKey:string):Date | undefined {
    if (this.parts(dayKey).length !== 3) return undefined;
    const date = new Date(`${dayKey}T00:00:00.000Z`);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }

  private pad(value:number):string { return String(value).padStart(2, '0'); }
}
