// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbCellValue } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export interface SpreadsheetFilePreview {
  columns:readonly string[];
  rows:readonly (readonly string[])[];
}

export interface SpreadsheetFileDescription {
  kindLabel:string;
  extensionLabel:string;
}

/** Converts a real typed table into the small plain-workbook preview shown in File info. */
export class SpreadsheetFileInfoPresenter {
  describeFile(fileName:string):SpreadsheetFileDescription {
    const name = fileName.trim().split(/[\\/]/).at(-1) ?? '';
    const extension = name.includes('.') ? name.split('.').at(-1)?.toLocaleLowerCase('en-US') ?? '' : '';
    const extensionLabel = extension ? extension.toLocaleUpperCase('en-US') : 'FILE';

    if (extension === 'xlsx') return { kindLabel:'Excel workbook', extensionLabel };
    if (extension === 'xlsm') return { kindLabel:'Excel macro-enabled workbook', extensionLabel };
    if (extension === 'xls') return { kindLabel:'legacy Excel workbook', extensionLabel };
    if (extension === 'csv') return { kindLabel:'CSV file', extensionLabel };
    if (extension === 'ods') return { kindLabel:'OpenDocument spreadsheet', extensionLabel };
    if (extension === 'xlsb') return { kindLabel:'Excel binary workbook', extensionLabel };
    return { kindLabel:extension ? `${extensionLabel} spreadsheet file` : 'spreadsheet file', extensionLabel };
  }

  sheetCountLabel(count:number):string {
    return `${count} ${count === 1 ? 'sheet' : 'sheets'}`;
  }

  present(database:SheetDatabase | undefined, sheetId:string):SpreadsheetFilePreview {
    const table = database?.schema().tables.find(candidate => candidate.sheetId === sheetId);
    if (!database || !table) return { columns:[], rows:[] };

    const columns = table.columns.slice(0, 5);
    const rows = database.listRows(sheetId, { columnIds:columns.map(column => column.id), limit:3 });

    return {
      columns:columns.map(column => column.name),
      rows:rows.map(row => columns.map(column => this.format(row.values[column.id], column.options.currency ?? 'USD'))),
    };
  }

  private format(value:SheetDbCellValue | undefined, currency:string):string {
    if (!value || value.type === 'empty') return '';
    if (value.type === 'text' || value.type === 'person' || value.type === 'url' || value.type === 'contact') return value.text;
    if (value.type === 'status') return value.label;
    if (value.type === 'number') return String(value.value);
    if (value.type === 'currency') {
      try { return new Intl.NumberFormat('en-US', { style:'currency', currency, minimumFractionDigits:2 }).format(value.value); }
      catch { return String(value.value); }
    }
    if (value.type === 'date') return value.iso;
    if (value.type === 'checkbox') return value.checked ? 'TRUE' : 'FALSE';
    if (value.type === 'link') return value.labels.join(', ');
    if (value.type === 'rollup') return value.value === null ? '' : String(value.value);
    if (value.type === 'files') return value.paths.join(', ');
    return '';
  }
}
