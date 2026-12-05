// SPDX-License-Identifier: GPL-2.0-or-later
/** Type surface for the JavaScript relative-time utility. */
export declare class TimeText {
  constructor(clock?: () => number);

  age(at: string | number): string;
  toMs(at: string | number): number | null;
  newestFirst<T extends Record<string, unknown>>(items: readonly T[], field: keyof T): T[];
}
