// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetDocument, SpreadsheetEdit } from '../SpreadsheetContracts';
import type {
  SheetDatabase, SheetDatabaseOpener, SheetDbActor, SheetDbActivityEntry, SheetDbBackLink,
  SheetDbListOptions, SheetDbOperation, SheetDbResult, SheetDbRow, SheetDbSchema,
} from './SheetDatabaseContracts';
import { WorkbookSheetDatabase } from './WorkbookSheetDatabase';
import { SheetDbValueCodec } from './SheetDbValueCodec';
import { SheetDbActivityEntryFactory, SheetDbIdFactory } from './SheetDbMetadataStores';

/** Opens OOXML database workbooks and gives CSV a clear, non-mutating refusal adapter. */
export class WorkbookSheetDatabaseOpener implements SheetDatabaseOpener {
  constructor(
    private readonly valueCodec = new SheetDbValueCodec(),
    private readonly idFactory = new SheetDbIdFactory(),
    private readonly activityFactory = new SheetDbActivityEntryFactory(),
  ) {}

  open(document: SpreadsheetDocument): SheetDatabase {
    if (document.format === 'csv') return new CsvSheetDatabase(document);
    if (document.format !== 'xlsx' && document.format !== 'xlsm') throw new Error('Sheet databases require an .xlsx or .xlsm workbook');

    return new WorkbookSheetDatabase(document, this.valueCodec, this.idFactory, this.activityFactory);
  }

  replay(document: SpreadsheetDocument, operations: readonly SheetDbOperation[], actor: SheetDbActor): { database: SheetDatabase; results: SheetDbResult[] } {
    const database = this.open(document);

    return { database, results: database.apply(operations, actor) };
  }
}

class CsvSheetDatabase implements SheetDatabase {
  readonly document: SpreadsheetDocument;
  private readonly reason = 'Save as Excel (.xlsx) to use column types.';

  constructor(document: SpreadsheetDocument) { this.document = document; }

  schema(): SheetDbSchema { return { version: 1, tables: [], links: [], views: [], pages: [], recentRequests: [] }; }
  isTable(_sheetId: string): boolean { return false; }
  listRows(_sheetId: string, _options?: SheetDbListOptions): SheetDbRow[] { return []; }
  countRows(_sheetId: string, _options?: SheetDbListOptions): number { return 0; }
  getRow(_sheetId: string, _rowId: string): SheetDbRow | null { return null; }
  backLinks(_sheetId: string, _rowId: string): SheetDbBackLink[] { return []; }
  activity(_sheetId: string, _rowId?: string, _limit?: number): SheetDbActivityEntry[] { return []; }
  check(operations: readonly SheetDbOperation[], _actor: SheetDbActor): SheetDbResult[] {
    return operations.map(() => ({ ok: false, reason: this.reason }));
  }
  apply(operations: readonly SheetDbOperation[], _actor: SheetDbActor): SheetDbResult[] {
    return operations.map(() => ({ ok: false, reason: this.reason }));
  }
  lastEdits(): readonly SpreadsheetEdit[] { return []; }
}
