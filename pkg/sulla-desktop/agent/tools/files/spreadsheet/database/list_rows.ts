// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { SheetDbListOptions } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbListRowsWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const options:SheetDbListOptions = {
      ...(typeof input.view_id === 'string' ? { viewId:input.view_id } : {}),
      ...(input.filters !== undefined ? { filters:this.filters(input.filters) } : {}),
      ...(Array.isArray(input.columns) ? { columnIds:this.stringArray(input.columns, 'columns') } : {}),
      ...(typeof input.offset === 'number' ? { offset:input.offset } : {}),
      ...(typeof input.limit === 'number' ? { limit:input.limit } : {}),
    };
    if (options.offset !== undefined && options.offset < 0) throw new Error('offset must be zero or greater.');
    if (options.limit !== undefined && options.limit < 0) throw new Error('limit must be zero or greater.');
    const fileId = await this.fileId(input);
    return this.result(await this.spreadsheetService().listDatabaseRows(fileId, input, this.sheetId(input), options));
  }
}
