// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export interface SheetDatabasePageHtmlInput {
  title: string;
  sheetId: string;
  sheetName: string;
  kind: 'list' | 'form';
  columns: SheetDbColumn[];
}

/** Keeps connected-page HTML generation in one place so the later SDK bridge can evolve it. */
export class SheetDatabasePageHtmlGenerator {
  generate(input: SheetDatabasePageHtmlInput): string {
    const title = this.escape(input.title.trim() || input.sheetName);
    const sheetName = this.escape(input.sheetName);
    const sheetId = this.escape(input.sheetId);
    const body = input.kind === 'form' ? this.form(input.columns) : this.list(input.columns);

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${ title }</title>
  <style>
    :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #202522; background: #f5f7f5; }
    body { margin: 0; padding: 24px; }
    main { max-width: 900px; margin: 0 auto; padding: 24px; background: #fff; border: 1px solid #dce3dd; border-radius: 14px; }
    h1 { margin: 0 0 6px; font-size: 1.7rem; font-weight: 650; }
    p { margin: 0 0 20px; color: #68736c; }
    table { width: 100%; border-collapse: collapse; text-align: left; }
    th, td { padding: 10px 12px; border-bottom: 1px solid #e5eae6; }
    th { color: #59665d; font-size: .85rem; }
    form { display: grid; gap: 14px; }
    label { display: grid; gap: 6px; font-weight: 600; }
    input { box-sizing: border-box; width: 100%; padding: 10px 12px; border: 1px solid #cbd5cd; border-radius: 8px; font: inherit; }
    button { justify-self: start; border: 0; border-radius: 8px; padding: 10px 16px; background: #286a4c; color: white; font: inherit; font-weight: 600; }
  </style>
</head>
<body>
  <main data-sulla-sheet-id="${ sheetId }">
    <h1>${ title }</h1>
    <p>Connected to ${ sheetName }</p>
    ${ body }
  </main>
  <script src="sulla-sheet://sdk.js"></script>
</body>
</html>`;
  }

  private list(columns: SheetDbColumn[]): string {
    const headers = columns.map(column => `<th scope="col">${ this.escape(column.name) }</th>`).join('');
    return `<table aria-label="${ this.escape(columns.map(column => column.name).join(', ')) }"><thead><tr>${ headers }</tr></thead><tbody><tr><td colspan="${ Math.max(1, columns.length) }">Loading sheet data…</td></tr></tbody></table>`;
  }

  private form(columns: SheetDbColumn[]): string {
    const fields = columns.map(column => {
      const id = this.escape(column.id);
      const name = this.escape(column.name);
      const type = this.inputType(column);
      return `<label for="field-${ id }">${ name }<input id="field-${ id }" name="${ id }" data-column-id="${ id }" type="${ type }"${ type === 'checkbox' ? '' : ' autocomplete="off"' }></label>`;
    }).join('\n      ');
    return `<form>${ fields }\n      <button type="submit">Submit</button></form>`;
  }

  private inputType(column: SheetDbColumn): string {
    if (column.type === 'number' || column.type === 'currency') return 'number';
    if (column.type === 'date') return 'date';
    if (column.type === 'checkbox') return 'checkbox';
    if (column.type === 'contact' && column.options.contactKind === 'email') return 'email';
    if (column.type === 'url') return 'url';
    return 'text';
  }

  private escape(value: string): string {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  }
}
