// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbAddRowWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const operation:SheetDbOperation = {
      op:'add-row',
      sheetId:this.sheetId(input),
      values:input.values as Record<string, unknown>,
      ...(typeof input.request_id === 'string' && input.request_id.trim() ? { requestId:input.request_id.trim() } : {}),
    };
    return this.apply(input, operation);
  }
}
