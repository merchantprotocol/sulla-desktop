// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbSetLinksWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const operation:SheetDbOperation = {
      op:'set-links',
      sheetId:this.sheetId(input),
      columnId:this.requiredString(input, 'column_id'),
      rowId:this.requiredString(input, 'row_id'),
      toRowIds:this.stringArray(input.to_row_ids, 'to_row_ids'),
    };
    return this.apply(input, operation);
  }
}
