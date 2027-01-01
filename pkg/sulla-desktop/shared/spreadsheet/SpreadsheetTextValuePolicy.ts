// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Keeps plain spreadsheet text distinct from numeric and formula-like input. */
export class SpreadsheetTextValuePolicy {
  private readonly numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

  parsePlainNumber(text:string):number | undefined {
    if (!this.numberPattern.test(text) || this.isLeadingZeroCode(text)) return undefined;
    const value = Number(text);

    if (!Number.isFinite(value)) return undefined;
    // Preserve the CSV's lexical form unless JavaScript's canonical rendering is identical.
    if (String(value) !== text) return undefined;
    if (this.hasTooManySignificantDigits(text)) return undefined;
    // Integers past 2^53 (long ids, card numbers) would lose digits as numbers.
    if (!text.includes('.') && !Number.isSafeInteger(value)) return undefined;

    return value;
  }

  needsQuotePrefix(text:string):boolean {
    return this.numberPattern.test(text) || text.startsWith('=');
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
