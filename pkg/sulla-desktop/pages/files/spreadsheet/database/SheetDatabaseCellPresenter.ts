// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellValue } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SheetDatabase, SheetDbCellValue, SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

/** Formats a typed database cell for compact grid and row-card display. */
export class SheetDatabaseCellPresenter {
  isAgent(value:SheetDbCellValue | undefined):boolean {
    return value?.type === 'person' && /^(?:agent:|sulla$)/i.test(value.text.trim());
  }

  initials(value:string):string {
    return value.trim().replace(/^agent:/i, '').split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase() ?? '').join('') || '?';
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

  text(value:SheetDbCellValue | undefined, column:SheetDbColumn, database?:SheetDatabase):string {
    if (!value || value.type === 'empty') return '';
    if (value.type === 'invalid') return this.rawText(value.raw);
    if (value.type === 'status') return value.label;
    if (value.type === 'date') return this.date(value.iso, column.options.withTime);
    if (value.type === 'checkbox') return value.checked ? 'Checked' : 'Unchecked';
    if (value.type === 'link') return value.labels.join(', ');
    if (value.type === 'files') return value.paths.join(', ');
    if (value.type === 'rollup') return this.rollup(value.value, column, database);
    if (value.type === 'number' || value.type === 'currency') return this.numeric(value.type, value.value, column);
    if (!('text' in value)) return '';
    if (value.type === 'person') return value.text.replace(/^agent:/i, '');
    return value.text;
  }

  displayColumn(database:SheetDatabase, column:SheetDbColumn):SheetDbColumn {
    const target = this.rollupTargetColumn(column, database);
    if (target?.type !== 'currency') return column;
    return {
      ...column,
      options:{ ...column.options, currency:target.options.currency ?? 'USD', decimals:target.options.decimals ?? 2 },
    };
  }

  private numeric(type:'number' | 'currency', value:number, column:SheetDbColumn):string {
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
    return new Intl.DateTimeFormat(undefined, withTime
      ? { dateStyle:'medium', timeStyle:'short' }
      : { dateStyle:'medium', timeZone:'UTC' }).format(date);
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
