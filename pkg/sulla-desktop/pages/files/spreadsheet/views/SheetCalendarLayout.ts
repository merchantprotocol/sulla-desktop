// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type SheetCalendarMode = 'month' | 'week';

/** Produces stable Monday-first Calendar grids without embedding date math in the view. */
export class SheetCalendarLayout {
  days(anchor:Date, mode:SheetCalendarMode):Date[] {
    const start = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
    if (mode === 'week') {
      start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
      return Array.from({ length:7 }, (_value, index) => this.addDays(start, index));
    }
    start.setDate(1);
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    const days:Date[] = [];
    while (days.length < 35 || days.at(-1)?.getMonth() === anchor.getMonth()) days.push(this.addDays(start, days.length));
    if (days.length % 7 !== 0) while (days.length % 7 !== 0) days.push(this.addDays(start, days.length));
    return days;
  }

  shift(anchor:Date, amount:number):Date {
    return this.addDays(anchor, amount);
  }

  private addDays(anchor:Date, amount:number):Date {
    const next = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
    next.setDate(next.getDate() + amount);
    return next;
  }

  navigate(anchor:Date, mode:SheetCalendarMode, direction:number):Date {
    const next = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
    if (mode === 'month') next.setMonth(next.getMonth() + direction, 1);
    else next.setDate(next.getDate() + direction * 7);
    return next;
  }

  dateKey(date:Date):string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }
}
