// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { SheetDbColumnOptions, SheetDbColumnType, SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbAddColumnWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const column = input.column as Record<string, unknown>;
    const operation:SheetDbOperation = {
      op:'add-column',
      sheetId:this.sheetId(input),
      ...(typeof input.index === 'number' ? { index:input.index } : {}),
      column:{
        name:String(column.name ?? ''),
        type:column.type as SheetDbColumnType,
        options:(column.options && typeof column.options === 'object' && !Array.isArray(column.options) ? column.options : {}) as SheetDbColumnOptions,
        ...(typeof column.primary === 'boolean' ? { primary:column.primary } : {}),
        ...(typeof column.id === 'string' ? { id:column.id } : {}),
      },
    };
    return this.apply(input, operation);
  }
}
