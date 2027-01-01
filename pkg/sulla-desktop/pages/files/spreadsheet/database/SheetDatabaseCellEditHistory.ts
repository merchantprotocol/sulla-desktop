// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export interface SheetDatabaseCellEdit {
  undo:SheetDbOperation;
  redo:SheetDbOperation;
}

/** Keeps this session's typed-cell edits separate from the spreadsheet grid's native history. */
export class SheetDatabaseCellEditHistory {
  private readonly undoEntries:SheetDatabaseCellEdit[] = [];
  private readonly redoEntries:SheetDatabaseCellEdit[] = [];

  get canUndo():boolean {
    return this.undoEntries.length > 0;
  }

  get canRedo():boolean {
    return this.redoEntries.length > 0;
  }

  record(edit:SheetDatabaseCellEdit):void {
    this.undoEntries.push({ undo:this.copy(edit.undo), redo:this.copy(edit.redo) });
    this.redoEntries.length = 0;
  }

  undo(apply:(operation:SheetDbOperation) => boolean):boolean {
    const edit = this.undoEntries.pop();

    if (!edit) return false;
    if (!apply(this.copy(edit.undo))) {
      this.undoEntries.push(edit);
      return false;
    }
    this.redoEntries.push(edit);
    return true;
  }

  redo(apply:(operation:SheetDbOperation) => boolean):boolean {
    const edit = this.redoEntries.pop();

    if (!edit) return false;
    if (!apply(this.copy(edit.redo))) {
      this.redoEntries.push(edit);
      return false;
    }
    this.undoEntries.push(edit);
    return true;
  }

  private copy(operation:SheetDbOperation):SheetDbOperation {
    if (operation.op === 'update-row') {
      const values = Object.fromEntries(Object.entries(operation.values).map(([key, value]) => [key, Array.isArray(value) ? [...value] : value]));
      return { ...operation, values };
    }
    if (operation.op === 'set-links') return { ...operation, toRowIds:[...operation.toRowIds] };
    return operation;
  }
}
