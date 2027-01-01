// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetCell, SpreadsheetDocument } from '../SpreadsheetContracts';
import type { SheetDbColumnType } from './SheetDatabaseContracts';

/** Infers a safe typed-table column from the scalar values already in a worksheet. */
export class SheetDbColumnTypeInferer {
  infer(
    document:SpreadsheetDocument,
    sheetId:string,
    headerRow:number,
    columnIndex:number,
    rowCount:number,
    primary = false,
  ):SheetDbColumnType {
    if (primary) return 'text';

    let inferred:'number' | 'date' | 'checkbox' | undefined;

    for (let row = headerRow + 1; row < rowCount; row++) {
      const cell = document.readCell(sheetId, { row, col:columnIndex });
      const next = this.typeOf(cell);

      // Blank/error constants cannot determine a type; uncached formulas are numeric until a result exists.
      if (!next) continue;
      if (next === 'text' || (inferred && inferred !== next)) return 'text';
      inferred = next;
    }

    return inferred ?? 'text';
  }

  private typeOf(cell:SpreadsheetCell):'text' | 'number' | 'date' | 'checkbox' | undefined {
    const value = cell.value;

    if (cell.formula !== undefined) {
      // An uncached formula still makes this a computed numeric column; errors do not infer a type.
      if (value.kind === 'empty') return 'number';
      if (value.kind === 'error') return undefined;
      if (value.kind !== 'number') return 'text';
      return this.isDateFormat(cell.style?.numberFormat) ? 'date' : 'number';
    }
    if (value.kind === 'empty') return undefined;
    if (value.kind === 'error') return undefined;
    // Excel stores dates as serial numbers with a date number format (e.g. numFmt 14 "mm-dd-yy").
    if (value.kind === 'number') return this.isDateFormat(cell.style?.numberFormat) ? 'date' : 'number';
    if (value.kind === 'date') return 'date';
    if (value.kind === 'boolean') return 'checkbox';
    return 'text';
  }

  /** True when a number format renders dates or times: d/m/y/h/s tokens outside quotes, escapes and [..] sections. */
  private isDateFormat(format:string | undefined):boolean {
    if (!format) return false;
    const section = format.split(';')[0]
      .replace(/"[^"]*"/g, '')
      .replace(/\\./g, '')
      .replace(/\[(?:h+|m+|s+)\]/gi, 'h')
      .replace(/\[[^\]]*\]/g, '');

    if (/general/i.test(section)) return false;
    return /[dmyhs]/i.test(section);
  }
}
