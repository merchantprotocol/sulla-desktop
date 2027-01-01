// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbDeleteRowWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const operation:SheetDbOperation = {
      op:'delete-row',
      sheetId:this.sheetId(input),
      rowId:this.requiredString(input, 'row_id'),
    };
    return this.apply(input, operation);
  }
}
