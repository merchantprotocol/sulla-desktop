// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbViewKind } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export type SpreadsheetTopMenuId = 'File' | 'Edit' | 'View' | 'Insert' | 'Format' | 'Data';

export type SpreadsheetHorizontalAlign = 'left' | 'center' | 'right';

export type SpreadsheetQuickNumberFormat = 'currency' | 'percent' | 'date' | null;

export interface SpreadsheetSelectedCellStyleState {
  bold:boolean;
  italic:boolean;
  horizontalAlign:SpreadsheetHorizontalAlign | null;
  numberFormat:SpreadsheetQuickNumberFormat;
  wrap:boolean;
}

export interface SpreadsheetSavedViewSummary {
  id:string;
  name:string;
  kind:SheetDbViewKind;
}

export interface SpreadsheetBoardGroupOption {
  columnId:string;
  columnName:string;
}

export interface SpreadsheetDocumentMenuState {
  fileName:string;
  saveStatus:'saved' | 'saving' | 'dirty' | 'conflict' | 'error';
  saveLabel:string;
  canUndo:boolean;
  canRedo:boolean;
  canRenameFile:boolean;
  canRestorePreviousVersion:boolean;
  canManageSheets:boolean;
  hasActiveCell:boolean;
  hasActiveRow:boolean;
  hasMultipleColumns:boolean;
  databaseAvailable:boolean;
  databaseModeActive:boolean;
  activeViewKind:SheetDbViewKind;
  activeViewId:string;
  activeViewName:string;
  activeFilterCount:number;
  savedViews:readonly SpreadsheetSavedViewSummary[];
  showFormattingToolbar:boolean;
  showFormulaBar:boolean;
  activeDock:'sites' | 'info' | null;
  freezeHeader:boolean;
  sortDirection:'asc' | 'desc' | null;
  boardGroupOptions:readonly SpreadsheetBoardGroupOption[];
  activeBoardGroupColumnId:string;
  selectedCellStyle:SpreadsheetSelectedCellStyleState;
}

/** Command surface exposed by SheetDatabaseGridPanel to SpreadsheetEditorShell. */
export interface SpreadsheetDatabaseGridCommandTarget {
  addRowAndFocus():boolean;
  openAddColumn():void;
  clearSelectedCell():boolean;
  deleteSelectedRow():boolean;
  deleteSelectedColumn():void;
  openSelectedColumnSettings():void;
  commitFormulaBarValue(rawValue:string):boolean;
  focusGrid():void;
}
