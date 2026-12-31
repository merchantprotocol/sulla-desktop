// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetUniverSession } from './SpreadsheetUniverSession';

import type { SpreadsheetDocument, SpreadsheetEdit } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

/** Composition seam for creating and disposing the UI-only Univer session. */
export class SpreadsheetUniverSessionFactory {
  create(
    container:HTMLElement,
    document:SpreadsheetDocument,
    fileName:string,
    applyEdits:(edits:readonly SpreadsheetEdit[]) => boolean,
    reportError:(message:string) => void,
    refreshGrid:(activeSheetId:string) => void,
  ):SpreadsheetUniverSession {
    return new SpreadsheetUniverSession(container, document, fileName, applyEdits, reportError, refreshGrid);
  }
}
