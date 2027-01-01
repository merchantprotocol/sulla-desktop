// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbCellValue, SheetDbColumn, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export interface SpreadsheetSummarySnapshot {
  rowCount:number;
  totalRows:number;
  metrics:readonly string[];
}

/** Presents the compact workbook footer from the current typed-table rows. */
export class SpreadsheetSummaryPresenter {
  present(database:SheetDatabase | undefined, sheetId:string, viewId?:string):SpreadsheetSummarySnapshot {
    if (!database) return { rowCount:0, totalRows:0, metrics:[] };

    const table = database.schema().tables.find(candidate => candidate.sheetId === sheetId);
    if (!table) return { rowCount:0, totalRows:0, metrics:[] };

    const allRows = database.listRows(sheetId);
    const visibleRows = viewId ? database.listRows(sheetId, { viewId }) : allRows;
    const statusColumn = table.columns.find(column => column.type === 'status');
    const ownerColumn = table.columns.find(column => column.type === 'person' && /owner/i.test(column.name))
      ?? table.columns.find(column => column.type === 'person');
    const valueColumn = table.columns.find(column => ['currency', 'number'].includes(column.type) && /price|value|amount/i.test(column.name))
      ?? table.columns.find(column => column.type === 'currency');
    const closedLabels = new Set((statusColumn?.options.statusOptions ?? [])
      .filter(option => /^(done|closed|complete|completed)$/i.test(option.label.trim()))
      .map(option => option.id));
    const openRows = statusColumn
      ? visibleRows.filter(row => !this.isClosed(row, statusColumn, closedLabels))
      : [];
    const metrics:string[] = [];

    if (statusColumn) metrics.push(`Open ${openRows.length}`);
    if (valueColumn && statusColumn) {
      const total = openRows.reduce((sum, row) => sum + this.numericValue(row.values[valueColumn.id]), 0);
      metrics.push(`Open value ${this.formatCurrency(total, valueColumn)}`);
    }
    if (ownerColumn) {
      const agentOwned = visibleRows.filter(row => this.cellText(row.values[ownerColumn.id]).toLocaleLowerCase('en-US').includes('sulla')).length;
      metrics.push(`Owned by Sulla ${agentOwned}`);
    }

    const connectedPages = database.schema().pages.filter(page => page.sheetId === sheetId && Boolean(page.pageFileId)).length;
    if (connectedPages) metrics.push(`${connectedPages} connected ${connectedPages === 1 ? 'page' : 'pages'}`);

    return { rowCount:visibleRows.length, totalRows:allRows.length, metrics };
  }

  private isClosed(row:SheetDbRow, column:SheetDbColumn, closedLabels:ReadonlySet<string>):boolean {
    const value = row.values[column.id];

    if (value?.type !== 'status') return false;
    if (closedLabels.size) return closedLabels.has(value.optionId);
    return /^(done|closed|complete|completed)$/i.test(value.label.trim());
  }

  private numericValue(value:SheetDbCellValue | undefined):number {
    if (!value) return 0;
    if (value.type === 'currency' || value.type === 'number') return Number.isFinite(value.value) ? value.value : 0;
    if (value.type === 'rollup') return typeof value.value === 'number' && Number.isFinite(value.value) ? value.value : 0;
    return 0;
  }

  private formatCurrency(value:number, column:SheetDbColumn):string {
    const currency = column.options.currency ?? 'USD';

    try {
      return new Intl.NumberFormat('en-US', { style:'currency', currency, minimumFractionDigits:2, maximumFractionDigits:2 }).format(value);
    }
    catch {
      return `${currency} ${value.toFixed(2)}`;
    }
  }

  private cellText(value:SheetDbCellValue | undefined):string {
    if (!value || value.type === 'empty') return '';
    if (value.type === 'text' || value.type === 'person' || value.type === 'url' || value.type === 'contact') return value.text;
    if (value.type === 'status') return value.label;
    if (value.type === 'number' || value.type === 'currency') return String(value.value);
    if (value.type === 'date') return value.iso;
    if (value.type === 'checkbox') return value.checked ? 'Yes' : 'No';
    if (value.type === 'link') return value.labels.join(', ');
    if (value.type === 'rollup') return value.value === null ? '' : String(value.value);
    if (value.type === 'files') return value.paths.join(', ');
    return '';
  }
}
