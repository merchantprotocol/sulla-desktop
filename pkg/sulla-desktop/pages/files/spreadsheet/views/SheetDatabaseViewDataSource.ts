// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  SheetDatabase,
  SheetDbBackLink,
  SheetDbOperation,
  SheetDbResult,
  SheetDbRow,
  SheetDbSchema,
  SheetDbView,
  SheetDbListOptions,
  SheetDbActor,
  SheetDbActivityEntry,
} from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SpreadsheetDocument, SpreadsheetEdit } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

import { SheetViewColumnPolicy } from './SheetViewColumnPolicy';

/** Adds a saved view's filters, order and hidden fields to the existing database read path. */
export class SheetDatabaseViewDataSource implements SheetDatabase {
  private readonly columnPolicy = new SheetViewColumnPolicy();

  constructor(
    private readonly source:SheetDatabase,
    private readonly view?:SheetDbView,
  ) {}

  get document():SpreadsheetDocument { return this.source.document; }

  schema():SheetDbSchema {
    const schema = this.source.schema();
    const hidden = new Set(this.view?.hiddenColumnIds ?? []);
    return {
      ...schema,
      tables:schema.tables.map(table => ({
        ...table,
        columns:this.columnPolicy.visible(table.columns).filter(column => table.sheetId !== this.view?.sheetId || !hidden.has(column.id)),
      })),
    };
  }

  isTable(sheetId:string):boolean { return this.source.isTable(sheetId); }

  listRows(sheetId:string, options:SheetDbListOptions = {}):SheetDbRow[] {
    if (!this.view || sheetId !== this.view.sheetId) return this.source.listRows(sheetId, options);
    return this.source.listRows(sheetId, {
      ...options,
      viewId:options.viewId ?? this.view.id,
      filters:options.filters ?? this.view.filters,
    });
  }

  countRows(sheetId:string, options:SheetDbListOptions = {}):number {
    if (!this.view || sheetId !== this.view.sheetId) return this.source.countRows(sheetId, options);
    return this.source.countRows(sheetId, {
      ...options,
      viewId:options.viewId ?? this.view.id,
      filters:options.filters ?? this.view.filters,
    });
  }

  getRow(sheetId:string, rowId:string):SheetDbRow | null { return this.source.getRow(sheetId, rowId); }
  backLinks(sheetId:string, rowId:string):SheetDbBackLink[] { return this.source.backLinks(sheetId, rowId); }
  activity(sheetId:string, rowId?:string, limit?:number):SheetDbActivityEntry[] { return this.source.activity(sheetId, rowId, limit); }
  check(operations:readonly SheetDbOperation[], actor:SheetDbActor):SheetDbResult[] { return this.source.check(operations, actor); }
  apply(operations:readonly SheetDbOperation[], actor:SheetDbActor):SheetDbResult[] { return this.source.apply(operations, actor); }
  lastEdits():readonly SpreadsheetEdit[] { return this.source.lastEdits(); }
}
