// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetFilesWorker } from './SpreadsheetFilesWorker';

import type { ToolResponse } from '../../base';
import type { AgentSpreadsheetWriteResult } from './SpreadsheetAgentService';

export class FilesSpreadsheetWriteRangeWorker extends SpreadsheetFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const fileId = await this.requireFileId(input);
    const baseVersionId = typeof input.base_version_id === 'string' ? input.base_version_id.trim() : '';
    if (!baseVersionId) throw new Error('base_version_id is required to safely write a spreadsheet range.');
    const result:AgentSpreadsheetWriteResult = await this.spreadsheetService().writeRange(
      fileId,
      input,
      baseVersionId,
      typeof input.sheet === 'string' ? input.sheet : undefined,
      String(input.range ?? ''),
      input.values,
    );
    return this.result(result, result.status !== 'conflict');
  }
}
