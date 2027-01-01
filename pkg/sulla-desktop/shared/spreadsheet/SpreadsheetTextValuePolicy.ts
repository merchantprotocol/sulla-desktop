// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Keeps plain spreadsheet text distinct from numeric and formula-like input. */
export class SpreadsheetTextValuePolicy {
  private readonly plainNumberPattern = /^-?\d+(?:\.\d+)?$/;
  private readonly numberLikePattern = /^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:e[+-]?\d+)?$/i;

  parsePlainNumber(text:string):number | undefined {
    if (!this.plainNumberPattern.test(text) || this.isLeadingZeroCode(text)) return undefined;
    if (text.includes('.') && text.length - text.indexOf('.') - 1 > 100) return undefined;
    const value = Number(text);

    if (!Number.isFinite(value)) return undefined;
    if (this.hasTooManySignificantDigits(text)) return undefined;
    // Integers past 2^53 (long ids, card numbers) would lose digits as numbers.
    if (!text.includes('.') && !Number.isSafeInteger(value)) return undefined;

    return value;
  }

  numberFormatFor(text:string):string | undefined {
    if (this.parsePlainNumber(text) === undefined) return undefined;
    const decimalPoint = text.indexOf('.');

    return decimalPoint < 0 ? undefined : `0.${'0'.repeat(text.length - decimalPoint - 1)}`;
  }

  needsQuotePrefix(text:string):boolean {
    return this.numberLikePattern.test(text) || text.startsWith('=');
  }

  private isLeadingZeroCode(text:string):boolean {
    if (text.includes('.')) return false;
    const digits = text.replace(/^[+-]/, '');

    return digits.length > 1 && digits.startsWith('0');
  }

  private hasTooManySignificantDigits(text:string):boolean {
    const digits = text.replace(/^[+-]/, '').replace('.', '').replace(/^0+/, '');

    return digits.length > 15;
  }
}
