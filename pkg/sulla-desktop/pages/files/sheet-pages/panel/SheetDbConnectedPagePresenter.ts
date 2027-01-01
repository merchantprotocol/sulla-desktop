// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbCellValue, SheetDbColumn, SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

/** Keeps connected-page labels and the granted-column summary consistent in the panel. */
export class SheetDbConnectedPagePresenter {
  pageTitle(path:string):string {
    const leaf = path.split(/[\\/]/).filter(Boolean).at(-1)?.replace(/\.html?$/iu, '') ?? '';
    const normalized = leaf.replace(/[-_]+/gu, ' ').trim().toLowerCase();
    if (/\b(track|tracking)\b/u.test(normalized)) return 'Track a job';
    if (/\b(quote|request)\b/u.test(normalized)) return 'Request a quote';
    return normalized.replace(/\b\p{L}/gu, letter => letter.toUpperCase()) || 'Connected page';
  }

  accessLabel(grant:SheetDbPageGrant):string {
    if (grant.access === 'read') return 'Read only';
    if (grant.access === 'read-add') return 'Can add rows';
    return 'Can edit rows';
  }

  grantedColumns(grant:SheetDbPageGrant, columns:readonly SheetDbColumn[]):SheetDbColumn[] {
    const byId = new Map(columns.map(column => [column.id, column] as const));
    return grant.columnIds.map(id => byId.get(id) ?? { id, name:id, type:'text', options:{} });
  }

  grantedColumnNames(grant:SheetDbPageGrant, columns:readonly SheetDbColumn[]):string {
    return this.grantedColumns(grant, columns).map(column => column.name).join(' · ');
  }

  tryHint(grant:SheetDbPageGrant, sheetName:string):string {
    const path = grant.pagePath.toLowerCase();
    if (grant.access === 'read-add') {
      return `Try it: send the form. A new row appears in ${sheetName}, and the page never sees anyone else’s rows.`;
    }
    if (/track|status/u.test(path)) {
      return `Try it: change the Status of job 1041 in the grid. The page updates as soon as the sheet saves.`;
    }
    return `Try it: change a granted value in the grid. The page updates as soon as ${sheetName} saves.`;
  }

  cellText(value:SheetDbCellValue | undefined, column?:SheetDbColumn):string {
    if (!value || value.type === 'empty') return '—';
    if (value.type === 'text' || value.type === 'url' || value.type === 'contact' || value.type === 'person') return value.text;
    if (value.type === 'status') return value.label;
    if (value.type === 'number' || value.type === 'currency') return new Intl.NumberFormat(undefined, {
      style:value.type === 'currency' ? 'currency' : 'decimal',
      ...(value.type === 'currency' ? { currency:column?.options.currency || 'USD' } : {}),
      ...(typeof column?.options.decimals === 'number' ? { minimumFractionDigits:column.options.decimals, maximumFractionDigits:column.options.decimals } : {}),
    }).format(value.value);
    if (value.type === 'date') return value.iso;
    if (value.type === 'checkbox') return value.checked ? 'Yes' : 'No';
    if (value.type === 'link') return value.labels.join(', ') || '—';
    if (value.type === 'files') return value.paths.join(', ') || '—';
    if (value.type === 'rollup') return value.value == null ? '—' : String(value.value);
    return value.reason || '—';
  }
}
