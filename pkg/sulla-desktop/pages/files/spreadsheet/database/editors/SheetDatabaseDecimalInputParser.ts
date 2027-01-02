// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Parses human-entered spreadsheet amounts without making punctuation part of the stored value. */
export class SheetDatabaseDecimalInputParser {
  parse(input:string):number | null {
    let value = input.trim().replace(/[\u00a0\u202f\s']/g, '');
    if (!value) return null;

    const negative = /^\(.*\)$/.test(value);
    if (negative) value = value.slice(1, -1);
    value = value.replace(/[,$€£¥₹₩₽₺₫₴¢]/g, '').replace(/(?:USD|CAD|EUR|GBP|AUD|NZD|JPY)/gi, '').replace(/,/g, '');

    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return null;
    return negative ? -Math.abs(parsed) : parsed;
  }
}
