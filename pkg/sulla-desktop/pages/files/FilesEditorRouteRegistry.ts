// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { documentEditorTypeIdForPath, type DocumentEditorTypeId } from './editor/editorTypes';
import { SpreadsheetFileType } from './SpreadsheetFileType';

export type FilesEditorType = DocumentEditorTypeId | 'spreadsheet';

/** Shared Files-app registration point for deciding which in-app editor opens a path. */
export class FilesEditorRouteRegistry {
  constructor(private readonly documentTypeForPath:(path:string) => DocumentEditorTypeId | undefined = documentEditorTypeIdForPath) {}

  editorTypeForPath(path:string):FilesEditorType | undefined {
    return SpreadsheetFileType.formatForPath(path) ? 'spreadsheet' : this.documentTypeForPath(path);
  }

  supports(path:string):boolean { return this.editorTypeForPath(path) !== undefined }
}
