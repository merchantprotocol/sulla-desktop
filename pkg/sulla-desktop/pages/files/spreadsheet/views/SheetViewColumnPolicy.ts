// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

/** Keeps the workbook's private metadata columns out of every user-facing view. */
export class SheetViewColumnPolicy {
  isVisible(column:SheetDbColumn):boolean {
    return !/^_sulla_/i.test(column.name.trim()) && !/^_sulla_/i.test(column.id.trim());
  }

  visible(columns:readonly SheetDbColumn[]):SheetDbColumn[] {
    return columns.filter(column => this.isVisible(column));
  }
}
