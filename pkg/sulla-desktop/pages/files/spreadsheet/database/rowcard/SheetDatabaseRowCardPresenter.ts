// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseCellPresenter } from '../SheetDatabaseCellPresenter';
import { SheetViewColumnPolicy } from '../../views/SheetViewColumnPolicy';

import type {
  SheetDatabase,
  SheetDbCellValue,
  SheetDbColumn,
  SheetDbRow,
} from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetSummary } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

export interface SheetDatabaseRowCardLookupField {
  id:string;
  sourceSheetName:string;
  sourceColumnId:string;
  column:SheetDbColumn;
  value:SheetDbCellValue;
}

export interface SheetDatabaseRowCardLinkGroup {
  sheetId:string;
  sheetName:string;
  column:SheetDbColumn;
  rows:SheetDbRow[];
}

export interface SheetDatabaseRowCardLinkedRecord {
  row:SheetDbRow;
  title:string;
  identifier:string;
  statusColumn?:SheetDbColumn;
  ownerColumn?:SheetDbColumn;
  dateColumn?:SheetDbColumn;
  priceColumn?:SheetDbColumn;
  statusValue?:SheetDbCellValue;
  ownerValue?:SheetDbCellValue;
  dateValue?:SheetDbCellValue;
  priceValue?:SheetDbCellValue;
}

export interface SheetDatabaseRowCardNeighbors {
  previous:SheetDbRow | null;
  next:SheetDbRow | null;
}

/** Shapes database rows into the small, labelled pieces used by the row card. */
export class SheetDatabaseRowCardPresenter {
  constructor(
    private readonly database:SheetDatabase,
    private readonly sheets:readonly SheetSummary[],
    private readonly cells = new SheetDatabaseCellPresenter(),
    private readonly columnPolicy = new SheetViewColumnPolicy(),
  ) {}

  titleParts(row:SheetDbRow | null, columns:readonly SheetDbColumn[]):{ title:string; identifier:string } {
    const primary = columns.find(column => column.primary) ?? columns[0];
    const raw = primary && row ? this.cells.text(row.values[primary.id], primary) : '';
    const match = raw.match(/^(\d{3,})\s+(.+)$/);

    return match ? { title:match[2] ?? raw, identifier:match[1] ?? '' }
      : { title:raw || (row ? `Row ${row.rowIndex + 1}` : 'Row details'), identifier:'' };
  }

  summaryColumns(columns:readonly SheetDbColumn[]):SheetDbColumn[] {
    return columns.filter(column => column.type === 'status' || column.type === 'person'
      || (column.type === 'date' && column.name.trim().toLowerCase() === 'due'));
  }

  fieldColumns(columns:readonly SheetDbColumn[]):SheetDbColumn[] {
    const visible = columns.filter(column => !column.primary && column.type !== 'files' && !this.isBacklinkColumn(column)
      && column.name.trim().toLowerCase() !== 'notes'
      && (column.type !== 'link' || column.name.trim().toLowerCase() === 'customer'));
    const priority = (column:SheetDbColumn):number => {
      const name = column.name.trim().toLowerCase();

      if (column.type === 'status') return 10;
      if (column.type === 'person') return 20;
      if (column.type === 'link' && name === 'customer') return 30;
      if (column.type === 'date' && name === 'due') return 40;
      if ((column.type === 'currency' || column.type === 'number') && name.includes('price')) return 50;
      if (column.type === 'checkbox' && name === 'done') return 60;
      if (column.type === 'files') return 70;
      if (column.type === 'link') return 80;
      return 90;
    };

    return visible.map((column, index) => ({ column, index })).sort((left, right) => priority(left.column) - priority(right.column) || left.index - right.index)
      .map(item => item.column);
  }

  dateMeta(value:SheetDbCellValue | undefined, column:SheetDbColumn):string {
    if (value?.type !== 'date') return this.cells.text(value, column);
    const raw = value.iso.length === 10 ? `${value.iso}T12:00:00` : value.iso;
    const date = new Date(raw);

    return Number.isNaN(date.getTime()) ? this.cells.text(value, column)
      : new Intl.DateTimeFormat(undefined, { weekday:'short', month:'short', day:'numeric' }).format(date);
  }

  lookupFields(row:SheetDbRow | null, columns:readonly SheetDbColumn[]):SheetDatabaseRowCardLookupField[] {
    if (!row) return [];
    const output: SheetDatabaseRowCardLookupField[] = [];

    for (const link of columns.filter(column => column.type === 'link' && !column.options.linkBacklink)) {
      const value = row.values[link.id];
      const targetSheetId = link.options.linkTargetSheetId;
      const targetRowId = value?.type === 'link' ? value.rowIds[0] : undefined;
      const targetRow = targetSheetId && targetRowId ? this.database.getRow(targetSheetId, targetRowId) : null;
      const targetTable = targetSheetId ? this.database.schema().tables.find(table => table.sheetId === targetSheetId) : undefined;
      const targetColumns = this.columnPolicy.visible(targetTable?.columns ?? []);
      const sourceSheetName = this.sheetName(targetSheetId ?? '');
      const address = targetColumns.find(item => item.name.trim().toLowerCase() === 'address');
      const phone = targetColumns.find(item => item.name.trim().toLowerCase() === 'phone');

      if (!targetRow || !address || !phone) continue;
      for (const column of [address, phone]) {
        output.push({
          id:`${link.id}:${targetRow.rowId}:${column.id}`,
          sourceSheetName,
          sourceColumnId:link.id,
          column,
          value:targetRow.values[column.id] ?? { type:'empty' },
        });
      }
    }
    return output;
  }

  linkGroups(sheetId:string, rowId:string):SheetDatabaseRowCardLinkGroup[] {
    const groups:SheetDatabaseRowCardLinkGroup[] = [];

    for (const table of this.database.schema().tables) {
      for (const column of table.columns.filter(item => item.type === 'link'
        && !item.options.linkBacklink && item.options.linkTargetSheetId === sheetId)) {
        const rows = this.database.listRows(table.sheetId).filter(row => {
          const value = row.values[column.id];
          return value?.type === 'link' && value.rowIds.includes(rowId);
        });

        groups.push({ sheetId:table.sheetId, sheetName:this.sheetName(table.sheetId), column, rows });
      }
    }
    return groups;
  }

  linkCandidates(group:SheetDatabaseRowCardLinkGroup, targetRowId:string):SheetDbRow[] {
    return this.database.listRows(group.sheetId).filter(row => {
      const value = row.values[group.column.id];
      return value?.type !== 'link' || !value.rowIds.includes(targetRowId);
    });
  }

  linkedRecord(row:SheetDbRow, sheetId:string):SheetDatabaseRowCardLinkedRecord {
    const table = this.database.schema().tables.find(item => item.sheetId === sheetId);
    const columns = this.columnPolicy.visible(table?.columns ?? []);
    const parts = this.titleParts(row, columns);
    const statusColumn = columns.find(column => column.type === 'status');
    const ownerColumn = columns.find(column => column.type === 'person');
    const dateColumn = columns.find(column => column.type === 'date' && column.name.trim().toLowerCase() === 'due')
      ?? columns.find(column => column.type === 'date');
    const priceColumn = columns.find(column => ['currency', 'number'].includes(column.type)
      && column.name.trim().toLowerCase().includes('price'));

    return {
      row,
      ...parts,
      statusColumn,
      ownerColumn,
      dateColumn,
      priceColumn,
      statusValue:statusColumn ? row.values[statusColumn.id] : undefined,
      ownerValue:ownerColumn ? row.values[ownerColumn.id] : undefined,
      dateValue:dateColumn ? row.values[dateColumn.id] : undefined,
      priceValue:priceColumn ? row.values[priceColumn.id] : undefined,
    };
  }

  notesColumn(columns:readonly SheetDbColumn[]):SheetDbColumn | undefined {
    return columns.find(column => column.name.trim().toLowerCase() === 'notes');
  }

  notesText(row:SheetDbRow | null, column:SheetDbColumn | undefined):string {
    return row && column ? this.cells.text(row.values[column.id], column) : '';
  }

  neighbors(sheetId:string, rowId:string):SheetDatabaseRowCardNeighbors {
    const rows = this.database.listRows(sheetId).sort((left, right) => left.rowIndex - right.rowIndex);
    const index = rows.findIndex(row => row.rowId === rowId);

    return { previous:index > 0 ? rows[index - 1] ?? null : null, next:index >= 0 ? rows[index + 1] ?? null : null };
  }

  isBacklinkColumn(column:SheetDbColumn):boolean {
    return column.type === 'link' && column.options.linkBacklink === true;
  }

  private sheetName(sheetId:string):string {
    return this.sheets.find(sheet => sheet.id === sheetId)?.name
      ?? this.database.schema().tables.find(table => table.sheetId === sheetId)?.sheetName
      ?? 'Linked sheet';
  }
}
