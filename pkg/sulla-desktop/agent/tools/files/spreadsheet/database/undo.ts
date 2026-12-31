// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbUndoWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const fileId = await this.fileId(input);
    const expectedVersionId = this.requiredString(input, 'expected_version_id');
    const versionId = this.requiredString(input, 'version_id');
    const result = await this.containerJson('/v1/files/' + encodeURIComponent(fileId) + '/restore', input, {
      method:'POST',
      body:JSON.stringify({ versionId, expectedVersionId }),
    });
    return this.result({ file_id:fileId, restored_version_id:versionId, expected_version_id:expectedVersionId, result });
  }
}
