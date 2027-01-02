// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellValue, SpreadsheetCellStyle } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SheetDatabase, SheetDbCellValue, SheetDbColumn, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

/** Formats a typed database cell for compact grid and row-card display. */
export class SheetDatabaseCellPresenter {
  isAgent(value:SheetDbCellValue | undefined):boolean {
    return value?.type === 'person' && /^(?:agent:|sulla$)/i.test(value.text.trim());
  }

  initials(value:string):string {
    return value.trim().replace(/^agent:/i, '').split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase() ?? '').join('') || '?';
  }

  firstName(value:SheetDbCellValue | undefined):string {
    if (value?.type !== 'person') return '';
    return value.text.replace(/^agent:/i, '').trim().split(/\s+/).filter(Boolean)[0] ?? '';
  }

  primaryText(
    value:SheetDbCellValue | undefined,
    column:SheetDbColumn,
    row?:SheetDbRow,
    columns:readonly SheetDbColumn[] = [],
  ):{ id:string; title:string } | undefined {
    if (!column.primary || value?.type !== 'text') return undefined;
    const idColumn = columns.find(candidate => this.isIdColumn(candidate));
    const id = idColumn && row ? this.idValue(row.values[idColumn.id]) : '';
    return id ? { id, title:idColumn?.id === column.id ? '' : value.text } : undefined;
  }

  isOverdue(value:SheetDbCellValue | undefined, row:SheetDbRow | undefined, columns:readonly SheetDbColumn[]):boolean {
    if (value?.type !== 'date' || !row || value.iso.slice(0, 10) >= this.todayKey()) return false;
    const statusColumn = columns.find(column => column.type === 'status');
    const status = statusColumn ? row.values[statusColumn.id] : undefined;
    if (status?.type === 'status' && /^(done|complete(?:d)?|closed|cancelled)$/i.test(status.label.trim())) return false;
    const doneColumn = columns.find(column => column.type === 'checkbox' && /^(done|complete(?:d)?)$/i.test(column.name.trim()));
    const done = doneColumn ? row.values[doneColumn.id] : undefined;
    return done?.type !== 'checkbox' || !done.checked;
  }

  typeHint(column:SheetDbColumn, database?:SheetDatabase):string {
    if (column.type === 'status') {
      const optionCount = column.options.statusOptions?.length ?? 0;
      return optionCount ? `Status · one of ${optionCount} options` : 'Status';
    }
    if (column.type === 'currency') return `Currency · ${column.options.currency ?? 'USD'}`;
    if (column.type === 'link') {
      const target = database?.schema().tables.find(table => table.sheetId === column.options.linkTargetSheetId)?.sheetName;
      return target ? `Link → ${target} row` : 'Link to another sheet';
    }
    const hints:Readonly<Record<string, string>> = {
      text:'Text · Names, notes, anything', number:'Number · Counts, hours, measurements',
      person:'Person or agent · A person or agent from your workspace', date:'Date · Due dates; shows on Calendar and Timeline',
      rollup:'Rollup · Sum or count from linked rows', files:'Files · Photos and PDFs from your Files',
      checkbox:'Checkbox · Yes or no', url:'Web link · A URL', contact:'Phone or email · Tap to call or write',
    };
    return hints[column.type] ?? column.type;
  }

  private isIdColumn(column:SheetDbColumn):boolean {
    return ['id', 'number', 'key', '#'].includes(column.name.trim().toLocaleLowerCase('en-US'));
  }

  private idValue(value:SheetDbCellValue | undefined):string {
    if (value?.type === 'text') return value.text.trim();
    return value?.type === 'number' ? String(value.value) : '';
  }

  displayValue(value:SheetDbCellValue | undefined, column:SheetDbColumn, database?:SheetDatabase):string {
    if (value?.type === 'person') return this.firstName(value);
    if (value?.type === 'files') return value.paths.length ? String(value.paths.length) : '';
    return this.text(value, column, database);
  }

  href(value:SheetDbCellValue | undefined, column:SheetDbColumn):string | undefined {
    if (!value || value.type === 'invalid' || value.type === 'empty') return undefined;
    const text = value.type === 'url' || value.type === 'contact' ? value.text.trim() : '';
    if (column.type === 'contact') {
      if (text.includes('@')) return `mailto:${text}`;
      const phone = text.replace(/[^+\d]/g, '');
      return phone ? `tel:${phone}` : undefined;
    }
    try {
      const url = new URL(text);
      return ['http:', 'https:'].includes(url.protocol) ? url.toString() : undefined;
    }
    catch {
      return undefined;
    }
  }

  text(value:SheetDbCellValue | undefined, column:SheetDbColumn, database?:SheetDatabase, style?:SpreadsheetCellStyle):string {
    if (!value || value.type === 'empty') return '';
    if (value.type === 'invalid') return this.rawText(value.raw);
    if (value.type === 'status') return value.label;
    if (value.type === 'date') return this.date(value.iso, column.options.withTime);
    if (value.type === 'checkbox') return value.checked ? 'Checked' : 'Unchecked';
    if (value.type === 'link') return value.labels.join(', ');
    if (value.type === 'files') return value.paths.join(', ');
    if (value.type === 'rollup') return this.rollup(value.value, column, database);
    if (value.type === 'number' || value.type === 'currency') return this.numeric(value.type, value.value, column, style?.numberFormat);
    if (!('text' in value)) return '';
    if (value.type === 'person') return value.text.replace(/^agent:/i, '');
    return value.text;
  }

  cellStyle(style?:SpreadsheetCellStyle):Record<string, string> {
    if (!style) return {};
    return {
      ...(style.bold ? { fontWeight:'700' } : {}),
      ...(style.italic ? { fontStyle:'italic' } : {}),
      ...(style.horizontalAlign ? { textAlign:style.horizontalAlign } : {}),
      ...(style.wrap ? { whiteSpace:'normal', overflowWrap:'anywhere' } : { whiteSpace:'nowrap' }),
    };
  }

  displayColumn(database:SheetDatabase, column:SheetDbColumn):SheetDbColumn {
    const target = this.rollupTargetColumn(column, database);
    if (target?.type !== 'currency') return column;
    return {
      ...column,
      options:{ ...column.options, currency:target.options.currency ?? 'USD', decimals:target.options.decimals ?? 2 },
    };
  }

  private numeric(type:'number' | 'currency', value:number, column:SheetDbColumn, numberFormat?:string):string {
    const format = numberFormat?.toLocaleLowerCase('en-US') ?? '';
    if (format.includes('%')) {
      return new Intl.NumberFormat(undefined, { style:'percent', maximumFractionDigits:2 }).format(value);
    }
    if (format.includes('$') || format.includes('€') || format.includes('£') || format.includes('¥')) {
      const currency = column.options.currency ?? (format.includes('€') ? 'EUR' : format.includes('£') ? 'GBP' : format.includes('¥') ? 'JPY' : 'USD');
      return this.currency(value, currency, column.options.decimals ?? 2);
    }
    if (type === 'currency') return this.currency(value, column.options.currency ?? 'USD', column.options.decimals ?? 2);
    return new Intl.NumberFormat(undefined, { maximumFractionDigits:column.options.decimals ?? 2 }).format(value);
  }

  private rollup(value:number | string | null, column:SheetDbColumn, database?:SheetDatabase):string {
    if (value === null) return '';
    const target = this.rollupTargetColumn(column, database);
    const currency = target?.type === 'currency' ? target.options.currency : column.options.currency;
    const decimals = target?.type === 'currency' ? target.options.decimals : column.options.decimals;
    if (typeof value === 'number' && currency && column.options.rollupAggregate !== 'count') {
      return this.currency(value, currency, decimals ?? 2);
    }
    return String(value);
  }

  private rollupTargetColumn(column:SheetDbColumn, database?:SheetDatabase):SheetDbColumn | undefined {
    if (column.type !== 'rollup' || !database) return undefined;
    const tables = database.schema().tables;
    const source = tables.find(table => table.columns.some(candidate => candidate.id === column.id));
    const rollup = source?.columns.find(candidate => candidate.id === column.id);
    const link = rollup?.type === 'rollup'
      ? source?.columns.find(candidate => candidate.id === rollup.options.rollupLinkColumnId && candidate.type === 'link')
      : undefined;
    return link?.options.linkTargetSheetId
      ? tables.find(table => table.sheetId === link.options.linkTargetSheetId)?.columns.find(candidate => candidate.id === rollup?.options.rollupTargetColumnId)
      : undefined;
  }

  private currency(value:number, currency:string, decimals:number):string {
    try {
      return new Intl.NumberFormat(undefined, { style:'currency', currency, minimumFractionDigits:decimals, maximumFractionDigits:decimals }).format(value);
    }
    catch {
      return `${currency} ${new Intl.NumberFormat(undefined, { maximumFractionDigits:decimals }).format(value)}`;
    }
  }

  private date(value:string, withTime = false):string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    if (withTime) return new Intl.DateTimeFormat(undefined, { dateStyle:'medium', timeStyle:'short' }).format(date);
    const dateKey = value.slice(0, 10);
    if (dateKey === this.todayKey()) return 'Today';
    const dateOnly = new Date(`${dateKey}T12:00:00Z`);
    return new Intl.DateTimeFormat('en-US', { weekday:'short', month:'short', day:'numeric', timeZone:'UTC' }).format(dateOnly);
  }

  private todayKey():string {
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  }

  private rawText(value:CellValue):string {
    if (value.kind === 'text') return value.text;
    if (value.kind === 'number') return value.raw ?? String(value.value);
    if (value.kind === 'date') return value.raw ?? String(value.serial);
    if (value.kind === 'boolean') return value.value ? 'TRUE' : 'FALSE';
    if (value.kind === 'error') return value.code;
    return 'Invalid value';
  }
}
