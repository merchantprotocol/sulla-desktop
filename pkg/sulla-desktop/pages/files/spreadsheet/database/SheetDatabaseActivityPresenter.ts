// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseCellPresenter } from './SheetDatabaseCellPresenter';

import type {
  SheetDatabase,
  SheetDbActivityEntry,
  SheetDbCellValue,
  SheetDbColumn,
} from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

/** Turns stored activity deltas into readable, typed row-card sentences. */
export class SheetDatabaseActivityPresenter {
  constructor(
    private readonly database:SheetDatabase,
    private readonly cells = new SheetDatabaseCellPresenter(),
  ) {}

  visibleEntries(entries:readonly SheetDbActivityEntry[]):SheetDbActivityEntry[] {
    return entries.filter(entry => {
      if (entry.action !== 'update') return true;
      const column = this.column(entry);
      return column?.type !== 'rollup' && !column?.readOnly;
    });
  }

  text(entry:SheetDbActivityEntry):string {
    const actor = entry.actor.name.trim() || entry.actor.id;
    const column = this.column(entry);
    const label = column?.name ?? 'row';
    if (entry.action === 'comment') return entry.after ?? '';
    if (entry.action === 'schema') return `${actor} changed the ${label} column.`;
    if (entry.action === 'add-row') return `${actor} added this row.`;
    if (entry.action === 'delete-row') return `${actor} deleted this row.`;
    if (entry.action === 'link') return `${actor} linked ${label} to ${this.linkLabel(column, entry.after)}.`;
    if (entry.action === 'unlink') return `${actor} unlinked ${label} from ${this.linkLabel(column, entry.before)}.`;
    if (!entry.before && !entry.after) return `${actor} changed ${label}.`;
    return `${actor} changed ${label} from ${this.value(entry.before, column)} to ${this.value(entry.after, column)}.`;
  }

  private column(entry:SheetDbActivityEntry):SheetDbColumn | undefined {
    if (!entry.columnId) return undefined;
    return this.database.schema().tables.find(table => table.sheetId === entry.sheetId)?.columns.find(column => column.id === entry.columnId);
  }

  private value(raw:string | undefined, column:SheetDbColumn | undefined):string {
    if (!raw) return '—';
    const parsed = this.parse(raw);
    if (!parsed) return raw;
    if (parsed.type === 'empty') return '—';
    if (!column) return parsed.type === 'text' ? parsed.text : JSON.stringify(parsed);
    return this.cells.text(parsed, column) || '—';
  }

  private parse(raw:string):SheetDbCellValue | undefined {
    try {
      const value:unknown = JSON.parse(raw);
      if (value && typeof value === 'object' && 'type' in value) return value as SheetDbCellValue;
    }
    catch {
      return undefined;
    }
    return undefined;
  }

  private linkLabel(column:SheetDbColumn | undefined, rowId:string | undefined):string {
    const targetSheetId = column?.options.linkTargetSheetId;
    if (!targetSheetId || !rowId) return '—';
    const row = this.database.getRow(targetSheetId, rowId);
    if (!row) return 'missing';
    const table = this.database.schema().tables.find(item => item.sheetId === targetSheetId);
    const primary = table?.columns.find(item => item.primary) ?? table?.columns[0];
    return primary ? this.cells.text(row.values[primary.id], primary) || `Row ${row.rowIndex + 1}` : `Row ${row.rowIndex + 1}`;
  }
}
