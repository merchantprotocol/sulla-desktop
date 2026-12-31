// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { SheetDbColumnOptions, SheetDbColumnType, SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbUpdateColumnWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const source = input.patch as Record<string, unknown>;
    const patch = {
      ...(typeof source.name === 'string' ? { name:source.name } : {}),
      ...(typeof source.type === 'string' ? { type:source.type as SheetDbColumnType } : {}),
      ...(source.options && typeof source.options === 'object' && !Array.isArray(source.options) ? { options:source.options as SheetDbColumnOptions } : {}),
      ...(typeof source.primary === 'boolean' ? { primary:source.primary } : {}),
    };
    const operation:SheetDbOperation = {
      op:'update-column',
      sheetId:this.sheetId(input),
      columnId:this.requiredString(input, 'column_id'),
      patch,
    };
    return this.apply(input, operation);
  }
}
