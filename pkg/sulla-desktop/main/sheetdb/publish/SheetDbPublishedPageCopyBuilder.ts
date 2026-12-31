// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbCellValue, SheetDbColumn, SheetDbPageGrant, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export interface SheetDbPublishedPageInput {
  title:string;
  grant:SheetDbPageGrant;
  /** Full schema column list stays private; the builder emits only grant.columnIds. */
  columns:SheetDbColumn[];
  /** Rows have already been filtered and restricted by SheetDatabase.listRows. */
  rows:SheetDbRow[];
}

export interface SheetDbPublishedSnapshot {
  columns:Array<{ id:string; name:string; type:SheetDbColumn['type'] }>;
  rows:Array<{ values:Record<string, unknown> }>;
}

/** Builds a fresh, static page; source HTML, workbook bytes and ungranted schema are never copied. */
export class SheetDbPublishedPageCopyBuilder {
  build(input:SheetDbPublishedPageInput):Uint8Array {
    const snapshot = this.snapshot(input);
    const title = this.escapeHtml(input.title.trim() || 'Shared page');
    const headers = snapshot.columns.map(column => `<th scope="col">${ this.escapeHtml(column.name) }</th>`).join('');
    const body = snapshot.rows.map(row => `<tr>${ snapshot.columns.map(column => `<td>${ this.escapeHtml(this.display(row.values[column.id])) }</td>`).join('') }</tr>`).join('');
    const json = JSON.stringify(snapshot).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
    const html = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${ title }</title><style>body{font:16px system-ui,sans-serif;margin:2rem;color:#202522}main{max-width:960px;margin:auto}table{width:100%;border-collapse:collapse}th,td{padding:.65rem;text-align:left;border-bottom:1px solid #dce3dd}th{color:#59665d}</style></head><body><main><h1>${ title }</h1><table><thead><tr>${ headers }</tr></thead><tbody>${ body }</tbody></table></main><script type="application/json" id="sulla-page-snapshot">${ json }</script></body></html>`;
    return new TextEncoder().encode(html);
  }

  private snapshot(input:SheetDbPublishedPageInput):SheetDbPublishedSnapshot {
    const table = input.columns;
    const grantedIds = input.grant.columnIds;
    if (!Array.isArray(grantedIds) || grantedIds.length === 0 || new Set(grantedIds).size !== grantedIds.length) {
      throw new Error('A public page needs a non-empty, duplicate-free column grant.');
    }
    const selected = grantedIds.map(id => table.find(column => column.id === id));
    if (selected.some(column => !column)) throw new Error('A public page grant refers to a missing sheet column.');
    const columns = selected as SheetDbColumn[];
    const allowed = new Set(grantedIds);
    const rows = input.rows.map(row => {
      if (Object.keys(row.values).some(columnId => !allowed.has(columnId))) throw new Error('A public page row contains an ungranted column.');
      const values:Record<string, unknown> = {};
      for (const column of columns) values[column.id] = this.value(row.values[column.id]);
      return { values };
    });
    return { columns:columns.map(({ id, name, type }) => ({ id, name, type })), rows };
  }

  private value(value:SheetDbCellValue | undefined):unknown {
    if (!value || value.type === 'empty') return null;
    if (value.type === 'text' || value.type === 'url' || value.type === 'contact' || value.type === 'person') return { type:value.type, text:value.text };
    if (value.type === 'number' || value.type === 'currency') return { type:value.type, value:value.value };
    if (value.type === 'status') return { type:value.type, label:value.label };
    if (value.type === 'date') return { type:value.type, iso:value.iso, ...(value.end ? { end:value.end } : {}) };
    if (value.type === 'checkbox') return { type:value.type, checked:value.checked };
    if (value.type === 'link') return { type:value.type, rowIds:[...value.rowIds] };
    if (value.type === 'rollup') return { type:value.type, value:value.value };
    if (value.type === 'files') return { type:value.type, paths:[...value.paths] };
    if (value.type === 'invalid') return { type:'invalid', raw:String(value.raw) };
    return { type:'empty' };
  }

  private display(value:unknown):string {
    if (value === null || value === undefined) return '';
    if (typeof value !== 'object') return String(value);
    const record = value as Record<string, unknown>;
    if (record.type === 'number' || record.type === 'currency') return String(record.value ?? '');
    if (record.type === 'status') return String(record.label ?? '');
    if (record.type === 'date') return String(record.iso ?? '');
    if (record.type === 'checkbox') return record.checked ? 'Yes' : 'No';
    if (record.type === 'link') return Array.isArray(record.rowIds) ? record.rowIds.join(', ') : '';
    if (record.type === 'rollup') return String(record.value ?? '');
    if (record.type === 'files') return Array.isArray(record.paths) ? record.paths.join(', ') : '';
    return String(record.text ?? record.raw ?? '');
  }

  private escapeHtml(value:string):string {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  }
}
