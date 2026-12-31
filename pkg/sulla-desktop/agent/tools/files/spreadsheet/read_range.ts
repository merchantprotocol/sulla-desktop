// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetFilesWorker } from './SpreadsheetFilesWorker';

import type { ToolResponse } from '../../base';

export class FilesSpreadsheetReadRangeWorker extends SpreadsheetFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const fileId = await this.requireFileId(input);
    return this.result(await this.spreadsheetService().readRange(
      fileId,
      input,
      typeof input.sheet === 'string' ? input.sheet : undefined,
      String(input.range ?? ''),
    ));
  }
}
