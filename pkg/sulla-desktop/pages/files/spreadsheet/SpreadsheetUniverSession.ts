// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetValueChangeType } from '@univerjs/preset-sheets-core';
import type { ISheetValueChangedEventParams } from '@univerjs/sheets/lib/types/facade/f-event';
import { createUniver, LocaleType } from '@univerjs/presets';
import SheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'; // typed locally for legacy Node resolution
import '@univerjs/preset-sheets-core/lib/index.css';

import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';

import { SpreadsheetDocumentUniverAdapter } from './SpreadsheetDocumentUniverAdapter';

import type { SpreadsheetDocument, SpreadsheetEdit, SpreadsheetStylePatch } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SpreadsheetChartType } from '@pkg/shared/spreadsheet/SpreadsheetChartModelBuilder';

type UniverWorkbook = ReturnType<ReturnType<typeof createUniver>['univerAPI']['createWorkbook']>;

export interface SpreadsheetGridViewportSnapshot {
  activeSheetId:string;
  selection?:{ startRow:number; startColumn:number; endRow:number; endColumn:number };
  scrollPositions:readonly { childPath:readonly number[]; top:number; left:number }[];
}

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
    private readonly container:HTMLElement,
    document:SpreadsheetDocument,
    fileName:string,
    private readonly applyEdits:(edits:readonly SpreadsheetEdit[]) => boolean,
    private readonly reportError:(message:string) => void,
    private readonly refreshGrid:(activeSheetId:string) => void,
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
    this.changeSubscription = this.univerAPI.addEvent(this.univerAPI.Event.SheetValueChanged, (event:ISheetValueChangedEventParams) => this.onSheetValueChanged(event));
  }

  activateSheet(sheetId:string):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getSheetBySheetId(sheetId);

    if (!sheet) return false;
    this.workbook.setActiveSheet(sheet);
    return true;
  }

  hasUncommittedEdit():boolean {
    const active = this.container.ownerDocument.activeElement;

    return Boolean(active && this.container.contains(active) && active.matches('input, textarea, [contenteditable="true"]'));
  }

  captureViewport():SpreadsheetGridViewportSnapshot {
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    return {
      activeSheetId:this.workbook.getActiveSheet().getSheetId(),
      ...(bounds ? { selection:{
        startRow:bounds.startRow,
        startColumn:bounds.startColumn,
        endRow:bounds.endRow,
        endColumn:bounds.endColumn,
      } } : {}),
      scrollPositions:this.captureScrollPositions(),
    };
  }

  restoreViewport(snapshot:SpreadsheetGridViewportSnapshot, fallbackSheetId:string):void {
    if (this.disposed) return;
    const activeSheetId = this.activateSheet(snapshot.activeSheetId) ? snapshot.activeSheetId : fallbackSheetId;

    if (activeSheetId !== snapshot.activeSheetId) this.activateSheet(activeSheetId);
    if (snapshot.selection) {
      try {
        const selection = this.workbook.getActiveSheet().getRange(
          snapshot.selection.startRow,
          snapshot.selection.startColumn,
          Math.max(1, snapshot.selection.endRow - snapshot.selection.startRow + 1),
          Math.max(1, snapshot.selection.endColumn - snapshot.selection.startColumn + 1),
        ) as unknown as { activate?:() => void };

        selection.activate?.();
      }
      catch {
        // The selected cell can disappear when the remote edit removes a row or column.
      }
    }
    this.restoreScrollPositions(snapshot.scrollPositions);
  }

  applyStyle(style:SpreadsheetStylePatch):boolean {
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!selected || !bounds) {
      this.reportError('Select a cell or range before formatting it.');
      return false;
    }
    if (!this.applyEdits([this.adapter.styleEdit(sheet.getSheetId(), bounds, style)])) return false;

    try {
      if (style.bold !== undefined) selected.setFontWeight(style.bold ? 'bold' : 'normal');
      if (style.italic !== undefined) selected.setFontStyle(style.italic ? 'italic' : 'normal');
      if (style.underline !== undefined) selected.setFontLine(style.underline ? 'underline' : 'none');
      if (style.fontColor !== undefined) selected.setFontColor(style.fontColor);
      if (style.fillColor !== undefined) selected.setBackgroundColor(style.fillColor);
      if (style.numberFormat !== undefined) selected.setNumberFormat(style.numberFormat);
      if (style.horizontalAlign !== undefined) selected.setHorizontalAlignment(style.horizontalAlign === 'right' ? 'normal' : style.horizontalAlign);
      if (style.verticalAlign !== undefined) selected.setVerticalAlignment(style.verticalAlign);
      if (style.wrap !== undefined) selected.setWrap(style.wrap);
      if (style.border !== undefined) {
        const borderType = style.border === 'all' ? this.univerAPI.Enum.BorderType.ALL
          : style.border === 'outer' ? this.univerAPI.Enum.BorderType.OUTSIDE
            : style.border === 'bottom' ? this.univerAPI.Enum.BorderType.BOTTOM : this.univerAPI.Enum.BorderType.NONE;

        selected.setBorder(borderType, this.univerAPI.Enum.BorderStyleTypes.THIN, '#000000');
      }
      return true;
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
  }

  applyColumnWidth(width:number):boolean {
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!bounds) {
      this.reportError('Select a cell in the column you want to resize.');
      return false;
    }
    const col = bounds.startColumn;

    if (!this.applyEdits([this.adapter.columnWidthEdit(sheet.getSheetId(), col, width)])) return false;
    try {
      sheet.setColumnWidth(col, width);
      return true;
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
  }

  applyFreeze(rows:number, cols:number):boolean {
    const sheet = this.workbook.getActiveSheet();

    if (!this.applyEdits([this.adapter.freezeEdit(sheet.getSheetId(), rows, cols)])) return false;
    try {
      if (!rows && !cols) sheet.cancelFreeze();
      else sheet.setFreeze({ startRow:rows, startColumn:cols, xSplit:cols, ySplit:rows });
      return true;
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
  }

  insertRows():boolean {
    return this.changeStructure('insert-rows');
  }

  deleteRows():boolean {
    return this.changeStructure('delete-rows');
  }

  insertColumns():boolean {
    return this.changeStructure('insert-cols');
  }

  deleteColumns():boolean {
    return this.changeStructure('delete-cols');
  }

  createChart(type:SpreadsheetChartType, title:string):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!selected || !bounds) {
      this.reportError('Select a data range with a header, category labels, and values before inserting a chart.');
      return false;
    }
    try {
      return this.applyEdits([this.adapter.chartEdit(sheet.getSheetId(), bounds, type, title)]);
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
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

  private captureScrollPositions():SpreadsheetGridViewportSnapshot['scrollPositions'] {
    const positions: { childPath:number[]; top:number; left:number }[] = [];
    const elements = [this.container, ...Array.from(this.container.querySelectorAll<HTMLElement>('*'))];

    for (const element of elements) {
      if (!element.scrollTop && !element.scrollLeft) continue;
      const childPath:number[] = [];
      let current:HTMLElement = element;

      while (current !== this.container) {
        const parent = current.parentElement;
        if (!parent) break;
        childPath.unshift(Array.prototype.indexOf.call(parent.children, current) as number);
        current = parent;
      }
      if (current === this.container) positions.push({ childPath, top:element.scrollTop, left:element.scrollLeft });
    }
    return positions;
  }

  private restoreScrollPositions(positions:SpreadsheetGridViewportSnapshot['scrollPositions']):void {
    for (const position of positions) {
      let target = this.container;
      let valid = true;

      for (const childIndex of position.childPath) {
        const child = target.children.item(childIndex);
        if (!(child instanceof HTMLElement)) {
          valid = false;
          break;
        }
        target = child;
      }
      if (!valid) continue;
      target.scrollTop = position.top;
      target.scrollLeft = position.left;
    }
  }

  private changeStructure(operation:'insert-rows' | 'delete-rows' | 'insert-cols' | 'delete-cols'):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!bounds) {
      this.reportError('Select a cell, row, or column before changing the grid structure.');
      return false;
    }
    const activeSheetId = sheet.getSheetId();
    const edit = this.adapter.structureEdit(activeSheetId, operation, bounds);

    if (!this.applyEdits([edit])) return false;
    this.refreshGrid(activeSheetId);
    return true;
  }
}
