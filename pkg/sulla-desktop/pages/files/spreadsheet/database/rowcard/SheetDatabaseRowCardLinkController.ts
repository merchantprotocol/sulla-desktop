// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbOperation, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetDatabaseRowCardLinkGroup } from './SheetDatabaseRowCardPresenter';

/** Applies a link from an inbound relationship without duplicating the row-card view logic. */
export class SheetDatabaseRowCardLinkController {
  constructor(private readonly applyOperations:(operations:readonly SheetDbOperation[]) => boolean) {}

  link(group:SheetDatabaseRowCardLinkGroup, linkedRow:SheetDbRow, targetRowId:string):boolean {
    const current = linkedRow.values[group.column.id];
    const currentIds = current?.type === 'link' ? current.rowIds : [];
    const toRowIds = group.column.options.allowMultiple ? [...new Set([...currentIds, targetRowId])] : [targetRowId];

    return this.applyOperations([{ op:'set-links', sheetId:group.sheetId, columnId:group.column.id, rowId:linkedRow.rowId, toRowIds }]);
  }
}
