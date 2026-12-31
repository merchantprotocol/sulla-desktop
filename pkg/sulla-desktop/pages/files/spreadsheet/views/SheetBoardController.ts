// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbOperation, SheetDbStatusOption } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import type { SheetViewOperationRunner } from './SheetViewRegistry';

/** Routes every Board move through update-row and the editor's save scheduler. */
export class SheetBoardController {
  constructor(
    private readonly sheetId:string,
    private readonly statusColumnId:string,
    private readonly run:SheetViewOperationRunner,
  ) {}

  move(rowId:string, destination:SheetDbStatusOption):boolean {
    if (!rowId || !this.statusColumnId) return false;
    const operation:SheetDbOperation = {
      op:'update-row',
      sheetId:this.sheetId,
      rowId,
      values:{ [this.statusColumnId]:destination.id },
    };
    return this.run([operation]);
  }
}
