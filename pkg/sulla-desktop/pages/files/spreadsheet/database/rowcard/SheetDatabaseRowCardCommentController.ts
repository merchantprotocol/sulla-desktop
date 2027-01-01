// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

/** Sends row comments through the same operation runner and workbook history as cell edits. */
export class SheetDatabaseRowCardCommentController {
  constructor(private readonly applyOperations:(operations:readonly SheetDbOperation[]) => boolean) {}

  submit(sheetId:string, rowId:string, draft:string):boolean {
    const text = draft.trim();

    if (!sheetId || !rowId || !text || text.length > 500) return false;
    return this.applyOperations([{ op:'add-comment', sheetId, rowId, text }]);
  }
}
