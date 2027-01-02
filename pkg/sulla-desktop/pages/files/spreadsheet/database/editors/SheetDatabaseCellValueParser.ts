// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbCellValue, SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import { SheetDatabaseDecimalInputParser } from './SheetDatabaseDecimalInputParser';

/** Converts formula-bar and editor text into the typed values accepted by the database controller. */
export class SheetDatabaseCellValueParser {
  constructor(private readonly decimals = new SheetDatabaseDecimalInputParser()) {}

  parse(rawValue:string, column:SheetDbColumn, database:SheetDatabase):SheetDbCellValue | null {
    const raw = rawValue.trim();
    if (!raw) return { type:'empty' };
    if (column.type === 'text') return { type:'text', text:rawValue };
    if (column.type === 'person') return { type:'person', text:raw.replace(/^agent:/i, 'agent:') };
    if (column.type === 'url') return { type:'url', text:rawValue };
    if (column.type === 'contact') return { type:'contact', text:rawValue };
    if (column.type === 'number' || column.type === 'currency') {
      const value = this.decimals.parse(rawValue);
      if (value === null) return null;
      return column.type === 'currency' ? { type:'currency', value } : { type:'number', value };
    }
    if (column.type === 'date') {
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { type:'date', iso:raw };
      const date = new Date(raw);
      return Number.isNaN(date.getTime()) ? null : { type:'date', iso:column.options.withTime ? date.toISOString() : date.toISOString().slice(0, 10) };
    }
    if (column.type === 'status') {
      const option = column.options.statusOptions?.find(candidate => candidate.id === raw || candidate.label.toLocaleLowerCase('en-US') === raw.toLocaleLowerCase('en-US'));
      return option ? { type:'status', optionId:option.id, label:option.label } : null;
    }
    if (column.type === 'checkbox') {
      if (/^(?:true|yes|1|checked)$/i.test(raw)) return { type:'checkbox', checked:true };
      if (/^(?:false|no|0|unchecked)$/i.test(raw)) return { type:'checkbox', checked:false };
      return null;
    }
    if (column.type === 'files') return { type:'files', paths:rawValue.split(/[\n,]/).map(path => path.trim()).filter(Boolean) };
    if (column.type === 'link') {
      const targetId = column.options.linkTargetSheetId;
      if (!targetId) return null;
      const target = database.schema().tables.find(table => table.sheetId === targetId);
      const labelColumn = target?.columns.find(candidate => candidate.primary) ?? target?.columns[0];
      if (!labelColumn) return null;
      const names = new Set(raw.split(',').map(name => name.trim().toLocaleLowerCase('en-US')));
      const matches = database.listRows(targetId).flatMap(row => {
        const value = row.values[labelColumn.id];
        const label = value?.type === 'text' ? value.text : value?.type === 'number' ? String(value.value) : '';
        return names.has(label.trim().toLocaleLowerCase('en-US')) ? [{ row, label:label.trim() }] : [];
      });
      return { type:'link', rowIds:matches.map(match => match.row.rowId), labels:matches.map(match => match.label || match.row.rowId) };
    }
    return null;
  }
}
