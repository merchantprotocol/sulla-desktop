// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CsvSpreadsheetCodec } from '@pkg/shared/spreadsheet/csv/CsvSpreadsheetCodec';
import { OoxmlSpreadsheetCodec } from '@pkg/shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { SpreadsheetCodecRegistry } from '@pkg/pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { WorkbookSheetDatabaseOpener } from '@pkg/shared/spreadsheet/database/WorkbookSheetDatabaseOpener';
import { FilesTool } from '../common';
import { SheetDatabaseOpenerRegistry } from './database/SheetDatabaseOpenerRegistry';
import { SpreadsheetA1RangeParser } from './SpreadsheetA1RangeParser';
import { SpreadsheetAgentService, type SpreadsheetFilesPort } from './SpreadsheetAgentService';
import { UniverSpreadsheetFormulaEvaluator } from './UniverSpreadsheetFormulaEvaluator';

import type { ToolResponse } from '../../base';

export abstract class SpreadsheetFilesWorker extends FilesTool {
  name = '';
  description = '';

  protected async requireFileId(input:Record<string, unknown>):Promise<string> {
    if (typeof input.path === 'string' && input.path.trim()) {
      const resolved = await this.resolvePath(input);
      if (!resolved || resolved.kind !== 'file' || !resolved.fileId) throw new Error('path must resolve to an existing spreadsheet file');
      return resolved.fileId;
    }
    if (typeof input.file_id === 'string' && input.file_id.trim()) return input.file_id.trim();
    throw new Error('Supply file_id or path for a Sulla Files spreadsheet.');
  }

  protected spreadsheetService():SpreadsheetAgentService {
    const codecs = new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]);
    return new SpreadsheetAgentService(this as unknown as SpreadsheetFilesPort, codecs, new SpreadsheetA1RangeParser(), new UniverSpreadsheetFormulaEvaluator(), this.sheetDatabaseOpenerRegistry());
  }

  /** Uses the same database core as the typed renderer grid. */
  protected sheetDatabaseOpenerRegistry():SheetDatabaseOpenerRegistry {
    return new SheetDatabaseOpenerRegistry(new WorkbookSheetDatabaseOpener());
  }

  protected result(value:unknown, success = true):ToolResponse {
    return { successBoolean:success, responseString:JSON.stringify(value, null, 2), result:value };
  }
}
