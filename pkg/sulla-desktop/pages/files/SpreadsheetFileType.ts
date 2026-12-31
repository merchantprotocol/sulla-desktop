// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetFormat } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

/** File-name routing for spreadsheet workbooks inside the Files app. */
export class SpreadsheetFileType {
  static formatForPath(path:string):SpreadsheetFormat | undefined {
    const normalized = path.toLowerCase();
    if (normalized.endsWith('.csv')) return 'csv';
    if (normalized.endsWith('.xlsx')) return 'xlsx';
    if (normalized.endsWith('.xlsm')) return 'xlsm';
    return undefined;
  }
}
