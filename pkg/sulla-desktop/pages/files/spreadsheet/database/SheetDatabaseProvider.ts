// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetDocument } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SheetDatabase, SheetDatabaseOpener } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

/** Renderer composition seam for the Epic C database core, which lives in shared/spreadsheet. */
export class SheetDatabaseProvider {
  constructor(private opener?:SheetDatabaseOpener) {}

  setOpener(opener:SheetDatabaseOpener):void {
    this.opener = opener;
  }

  open(document:SpreadsheetDocument):SheetDatabase | undefined {
    return this.opener?.open(document);
  }
}
