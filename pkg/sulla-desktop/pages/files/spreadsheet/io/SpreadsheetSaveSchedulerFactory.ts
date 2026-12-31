// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetSaveScheduler } from './SpreadsheetSaveScheduler';

import type { SpreadsheetFileGateway, SpreadsheetFileRef } from './SpreadsheetFileGateway';

/** Creates the existing version-pinned save scheduler at the Files editor composition boundary. */
export class SpreadsheetSaveSchedulerFactory {
  create(gateway:SpreadsheetFileGateway, fileRef:SpreadsheetFileRef, baseVersionId:string):SpreadsheetSaveScheduler {
    return new SpreadsheetSaveScheduler(gateway, fileRef, baseVersionId);
  }
}
