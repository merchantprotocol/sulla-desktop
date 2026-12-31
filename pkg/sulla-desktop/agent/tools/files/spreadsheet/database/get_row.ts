// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbGetRowWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const fileId = await this.fileId(input);
    return this.result(await this.spreadsheetService().getDatabaseRow(
      fileId,
      input,
      this.sheetId(input),
      this.requiredString(input, 'row_id'),
    ));
  }
}
