// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbMakeTableWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const operation:SheetDbOperation = {
      op:'make-table',
      sheetId:this.sheetId(input),
      ...(typeof input.header_row === 'number' ? { headerRow:input.header_row } : {}),
    };
    return this.apply(input, operation);
  }
}
