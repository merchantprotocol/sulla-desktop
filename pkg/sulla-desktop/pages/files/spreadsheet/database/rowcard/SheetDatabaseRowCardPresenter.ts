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
  amountColumn?:SheetDbColumn;
  statusValue?:SheetDbCellValue;
  ownerValue?:SheetDbCellValue;
  dateValue?:SheetDbCellValue;
  amountValue?:SheetDbCellValue;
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
    const identifierColumn = this.identifierColumn(columns);
    const primary = columns.find(column => column.primary) ?? columns[0];
    const titleColumn = primary?.id !== identifierColumn?.id ? primary
      : columns.find(column => column.type === 'text' && column.id !== identifierColumn?.id);
    const raw = titleColumn && row ? this.cells.text(row.values[titleColumn.id], titleColumn) : '';
    const identifier = identifierColumn && row ? this.cells.text(row.values[identifierColumn.id], identifierColumn) : '';

    return { title:raw || (row ? `Row ${row.rowIndex + 1}` : 'Row details'), identifier };
  }

  summaryColumns(columns:readonly SheetDbColumn[]):SheetDbColumn[] {
    return columns.filter(column => column.type === 'status' || column.type === 'person' || column.type === 'date');
  }

  fieldColumns(columns:readonly SheetDbColumn[]):SheetDbColumn[] {
    const identifierColumn = this.identifierColumn(columns);
    const longText = this.longTextColumn(columns);
    const visible = columns.filter(column => !column.primary && column.type !== 'files' && !this.isBacklinkColumn(column)
      && column.id !== identifierColumn?.id && column.id !== longText?.id);
    const priority:Record<SheetDbColumn['type'], number> = {
      status:10, person:20, link:30, date:40, currency:50, number:55, checkbox:60,
      text:70, contact:80, url:85, rollup:90, files:100,
    };

    return visible.map((column, index) => ({ column, index })).sort((left, right) => priority[left.column.type] - priority[right.column.type] || left.index - right.index)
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
      const targetColumns = this.columnPolicy.visible(targetTable?.columns ?? [])
        .filter(column => !column.primary && column.type !== 'files' && !this.isBacklinkColumn(column)).slice(0, 3);
      const sourceSheetName = this.sheetName(targetSheetId ?? '');

      if (!targetRow) continue;
      for (const column of targetColumns) {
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
    const dateColumn = columns.find(column => column.type === 'date');
    const amountColumn = columns.find(column => column.type === 'currency' || column.type === 'number');

    return {
      row,
      ...parts,
      statusColumn,
      ownerColumn,
      dateColumn,
      amountColumn,
      statusValue:statusColumn ? row.values[statusColumn.id] : undefined,
      ownerValue:ownerColumn ? row.values[ownerColumn.id] : undefined,
      dateValue:dateColumn ? row.values[dateColumn.id] : undefined,
      amountValue:amountColumn ? row.values[amountColumn.id] : undefined,
    };
  }

  longTextColumn(columns:readonly SheetDbColumn[]):SheetDbColumn | undefined {
    const identifierColumn = this.identifierColumn(columns);

    return columns.find(column => column.type === 'text' && !column.primary && column.id !== identifierColumn?.id);
  }

  longText(row:SheetDbRow | null, column:SheetDbColumn | undefined):string {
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

  private identifierColumn(columns:readonly SheetDbColumn[]):SheetDbColumn | undefined {
    return columns.find(column => /^(?:row\s*)?(?:id|number|key|#)$/i.test(column.name.trim()));
  }
}
