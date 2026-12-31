// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import type { ToolResponse } from '../../../base';

interface FileVersionHistoryEntry {
  id?:unknown;
  deleted?:unknown;
}

export class FilesSheetDbUndoWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const fileId = await this.fileId(input);
    const expectedVersionId = this.requiredString(input, 'expected_version_id');
    const history = await this.containerJson<unknown>('/v1/files/' + encodeURIComponent(fileId) + '/history', input);
    if (!Array.isArray(history)) throw new Error('Files did not return the spreadsheet version history.');
    const currentIndex = history.findIndex(entry =>
      !!entry && typeof entry === 'object' && (entry as FileVersionHistoryEntry).id === expectedVersionId);
    if (currentIndex < 0) throw new Error('expected_version_id is not present in this file history; refresh files_history and retry.');
    const previous = history.slice(currentIndex + 1).find(entry =>
      !!entry && typeof entry === 'object' && typeof (entry as FileVersionHistoryEntry).id === 'string' && (entry as FileVersionHistoryEntry).deleted !== true);
    const versionId = previous && (previous as FileVersionHistoryEntry).id;
    if (typeof versionId !== 'string') throw new Error('There is no earlier restorable spreadsheet version to undo to.');
    const result = await this.containerJson('/v1/files/' + encodeURIComponent(fileId) + '/restore', input, {
      method:'POST',
      body:JSON.stringify({ versionId, expectedVersionId }),
    });
    return this.result({ file_id:fileId, restored_version_id:versionId, expected_version_id:expectedVersionId, result });
  }
}
