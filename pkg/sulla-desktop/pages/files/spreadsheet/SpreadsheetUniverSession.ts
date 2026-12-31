// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetValueChangeType, type ISheetValueChangedEventParams } from '@univerjs/preset-sheets-core';
import { createUniver, LocaleType } from '@univerjs/presets';
import SheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US';
import '@univerjs/preset-sheets-core/lib/index.css';

import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';

import { SpreadsheetDocumentUniverAdapter } from './SpreadsheetDocumentUniverAdapter';

import type { SpreadsheetDocument, SpreadsheetEdit } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

type UniverWorkbook = ReturnType<ReturnType<typeof createUniver>['univerAPI']['createWorkbook']>;

/** Owns one Univer grid and projects cell edits into the byte-preserving document. */
export class SpreadsheetUniverSession {
  private readonly univer:ReturnType<typeof createUniver>['univer'];
  private readonly univerAPI:ReturnType<typeof createUniver>['univerAPI'];
  private readonly workbook:UniverWorkbook;
  private readonly adapter:SpreadsheetDocumentUniverAdapter;
  private readonly changeSubscription:{ dispose():void };
  private restoring = false;
  private disposed = false;

  constructor(
    container:HTMLElement,
    document:SpreadsheetDocument,
    fileName:string,
    private readonly applyEdits:(edits:readonly SpreadsheetEdit[]) => boolean,
    private readonly reportError:(message:string) => void,
  ) {
    this.adapter = new SpreadsheetDocumentUniverAdapter(document);
    const created = createUniver({
      locale:LocaleType.EN_US,
      locales:{ [LocaleType.EN_US]:SheetsCoreEnUS },
      presets:[UniverSheetsCorePreset({ container, header:false, toolbar:false, footer:false, formulaBar:false, contextMenu:false })],
    });
    this.univer = created.univer;
    this.univerAPI = created.univerAPI;
    this.workbook = this.univerAPI.createWorkbook(this.adapter.workbookData(fileName));
    const firstVisible = document.sheets.find(sheet => !sheet.hidden) ?? document.sheets[0];

    if (firstVisible) this.workbook.setActiveSheet(firstVisible.id);
    this.changeSubscription = this.univerAPI.addEvent(this.univerAPI.Event.SheetValueChanged, event => this.onSheetValueChanged(event));
  }

  activateSheet(sheetId:string):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getSheetBySheetId(sheetId);

    if (!sheet) return false;
    this.workbook.setActiveSheet(sheet);
    return true;
  }

  dispose():void {
    if (this.disposed) return;
    this.disposed = true;
    this.changeSubscription.dispose();
    this.univer.dispose();
  }

  private onSheetValueChanged(event:ISheetValueChangedEventParams):void {
    if (this.disposed || this.restoring || event.payload.id !== SheetValueChangeType.SET_RANGE_VALUES) return;
    const sheetId = event.payload.params.subUnitId;

    if (event.payload.params.unitId !== this.workbook.getId()) return;
    const edits = this.adapter.editsFrom(event);

    if (!edits.length) return;
    let restore = false;

    try {
      restore = !this.applyEdits(edits);
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      restore = true;
    }
    if (!restore) return;

    this.restoring = true;
    try {
      this.adapter.restoreRanges(this.workbook, sheetId, event);
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
    }
    finally {
      this.restoring = false;
    }
  }

  private errorMessage(error:unknown):string {
    return error instanceof Error ? error.message : String(error);
  }
}
