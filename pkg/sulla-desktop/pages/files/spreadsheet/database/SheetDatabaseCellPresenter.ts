// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbCellValue, SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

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

  text(value:SheetDbCellValue | undefined, column:SheetDbColumn):string {
    if (!value || value.type === 'empty') return '';
    if (value.type === 'invalid') return String(value.raw ?? 'Invalid value');
    if (value.type === 'status') return value.label;
    if (value.type === 'date') return this.date(value.iso, column.options.withTime);
    if (value.type === 'checkbox') return value.checked ? 'Checked' : 'Unchecked';
    if (value.type === 'link') return value.labels.join(', ');
    if (value.type === 'files') return value.paths.join(', ');
    if (value.type === 'rollup') return value.value === null ? '' : String(value.value);
    if (value.type === 'number' || value.type === 'currency') return this.numeric(value.type, value.value, column);
    if (!('text' in value)) return '';
    if (value.type === 'person') return value.text.replace(/^agent:/i, '');
    return value.text;
  }

  private numeric(type:'number' | 'currency', value:number, column:SheetDbColumn):string {
    if (type === 'currency') return this.currency(value, column.options.currency ?? 'USD', column.options.decimals ?? 2);
    return new Intl.NumberFormat(undefined, { maximumFractionDigits:column.options.decimals ?? 2 }).format(value);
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
}
