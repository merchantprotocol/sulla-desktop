// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetDocument } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SheetDatabase, SheetDatabaseOpener } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

/** Constructor-injected seam for the shared Epic C database core. */
export class SheetDatabaseOpenerRegistry {
  constructor(private readonly opener?: SheetDatabaseOpener) {}

  tryOpen(document: SpreadsheetDocument): SheetDatabase | undefined {
    return this.opener?.open(document);
  }

  open(document: SpreadsheetDocument): SheetDatabase {
    if (!this.opener) {
      throw new Error('Sheet database core is not wired into the agent spreadsheet tools yet.');
    }
    return this.opener.open(document);
  }
}
