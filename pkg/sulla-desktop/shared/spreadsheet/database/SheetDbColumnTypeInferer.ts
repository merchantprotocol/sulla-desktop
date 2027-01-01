// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellValue, SpreadsheetDocument } from '../SpreadsheetContracts';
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
      const next = this.typeOf(cell.value);

      // Empty or formula-error results cannot determine a column type; other scalar cells can.
      if (!next) continue;
      if (next === 'text' || (inferred && inferred !== next)) return 'text';
      inferred = next;
    }

    return inferred ?? 'text';
  }

  private typeOf(value:CellValue):'text' | 'number' | 'date' | 'checkbox' | undefined {
    if (value.kind === 'empty' || value.kind === 'error') return undefined;
    if (value.kind === 'number') return 'number';
    if (value.kind === 'date') return 'date';
    if (value.kind === 'boolean') return 'checkbox';
    return 'text';
  }
}
