// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  CellAddress, CellRange, CellValue, PreservedFeature, SpreadsheetBlockedEdit, SpreadsheetCell,
  SpreadsheetDocument, SpreadsheetEdit, SpreadsheetFormat, SpreadsheetSaveResult, SheetSummary,
} from '../SpreadsheetContracts';
import { FormulaTextMapper } from './FormulaTextMapper';
import { OoxmlFormulaDependency } from './OoxmlFormulaDependency';
import { OoxmlSpreadsheetPackageSaver } from './OoxmlSpreadsheetPackageSaver';
import { OoxmlWorkbookIndex, type OoxmlSheetInfo } from './OoxmlWorkbookIndex';
import { OoxmlWorksheetPart } from './OoxmlWorksheetPart';
import { OoxmlZipWriter } from './OoxmlZipWriter';

export interface OoxmlSheetState {
  info: OoxmlSheetInfo;
  part: OoxmlWorksheetPart;
  overrides: Map<string, SpreadsheetCell | null>;
}

export interface OoxmlDocumentState {
  sheets: OoxmlSheetState[];
  workbookChanged: boolean;
  structureChanged: boolean;
}

/** Workbook facade backed by immutable source bytes and a replayable ordered edit log. */
export class OoxmlSpreadsheetDocument implements SpreadsheetDocument {
  readonly format: SpreadsheetFormat;
  readonly warnings: readonly string[] = [];
  readonly preserved: readonly PreservedFeature[];
  private readonly baseState: OoxmlDocumentState;
  private readonly saver: OoxmlSpreadsheetPackageSaver;
  private readonly dependencies = new OoxmlFormulaDependency();
  private state: OoxmlDocumentState;
  private editLog: SpreadsheetEdit[] = [];

  constructor(
    private readonly index: OoxmlWorkbookIndex,
    private readonly zip: OoxmlZipWriter,
    bytes: Uint8Array,
    format: SpreadsheetFormat,
    private readonly formulas = new FormulaTextMapper(),
  ) {
    this.format = format;
    this.preserved = index.preservedFeatures.map(feature => ({
      kind: feature.kind as PreservedFeature['kind'], sheet: feature.sheet, detail: feature.detail,
    }));
    this.baseState = this.createBaseState();
    this.state = this.cloneState(this.baseState);
    this.saver = new OoxmlSpreadsheetPackageSaver(index, zip, this.baseState, bytes);
  }

  get sheets(): readonly SheetSummary[] {
    return this.state.sheets.map(sheet => {
      let rowCount = sheet.part.rowCount;
      let colCount = sheet.part.colCount;

      for (const [key, cell] of sheet.overrides) {
        if (!cell) continue;
        const [row, col] = key.split(':').map(Number);

        rowCount = Math.max(rowCount, row + 1);
        colCount = Math.max(colCount, col + 1);
      }

      return {
        id: sheet.info.id, name: sheet.info.name, rowCount, colCount,
        hidden: sheet.info.hidden, readOnly: sheet.info.readOnly,
      };
    });
  }

  get edits(): readonly SpreadsheetEdit[] {
    return [...this.editLog];
  }

  readCell(sheetId: string, address: CellAddress): SpreadsheetCell {
    const sheet = this.state.sheets.find(item => item.info.id === sheetId);

    if (!sheet) return { value: { kind: 'empty' } };
    const key = sheet.part.cellKey(address);

    if (sheet.overrides.has(key)) return this.copyCell(sheet.overrides.get(key) ?? { value: { kind: 'empty' } });
    const node = sheet.part.cells.get(sheet.part.ref(address));

    return node ? this.copyCell(node.cell) : { value: { kind: 'empty' } };
  }

  readRange(sheetId: string, range: CellRange): SpreadsheetCell[][] {
    const rows = Math.max(0, range.end.row - range.start.row + 1);
    const columns = Math.max(0, range.end.col - range.start.col + 1);

    if (rows * columns > 250_000) throw new Error('Requested spreadsheet range exceeds the read limit');

    return Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, col) =>
      this.readCell(sheetId, { row: range.start.row + row, col: range.start.col + col })));
  }

  check(edit: SpreadsheetEdit): SpreadsheetBlockedEdit | null {
    const candidate = this.cloneState(this.state);
    const result = this.applyOne(candidate, edit, this.editLog);

    return result.blocked ?? null;
  }

  apply(edits: readonly SpreadsheetEdit[]): SpreadsheetBlockedEdit[] {
    const candidate = this.cloneState(this.state);
    const accepted: SpreadsheetEdit[] = [];
    const blocked: SpreadsheetBlockedEdit[] = [];

    for (const edit of edits) {
      const result = this.applyOne(candidate, edit, [...this.editLog, ...accepted]);

      if (result.blocked) blocked.push(result.blocked);
      else if (result.changed) accepted.push(edit);
    }
    if (blocked.length) return blocked;
    this.state = candidate;
    this.editLog = [...this.editLog, ...accepted];

    return [];
  }

  revertTo(editCount: number): void {
    if (!Number.isInteger(editCount) || editCount < 0 || editCount > this.editLog.length) throw new RangeError('Edit count is outside the edit log');
    const nextLog = this.editLog.slice(0, editCount);
    const nextState = this.cloneState(this.baseState);

    for (const [index, edit] of nextLog.entries()) {
      const result = this.applyOne(nextState, edit, nextLog.slice(0, index));

      if (result.blocked) throw new Error(`Cannot replay saved spreadsheet edit: ${ result.blocked.reason }`);
    }
    this.state = nextState;
    this.editLog = nextLog;
  }

  save(): SpreadsheetSaveResult {
    return this.saver.save(this.state, this.editLog);
  }

  private createBaseState(): OoxmlDocumentState {
    const sheets = this.index.initialSheets.map(info => ({
      info: { ...info },
      part: this.readableSheetPart(info),
      overrides: new Map<string, SpreadsheetCell | null>(),
    }));

    return { sheets, workbookChanged: false, structureChanged: false };
  }

  private readableSheetPart(info: OoxmlSheetInfo): OoxmlWorksheetPart {
    const bytes = this.zip.readPart(info.partName);

    try {
      return new OoxmlWorksheetPart(bytes, this.index.parts.sharedStrings, this.formulas);
    } catch (error) {
      if (!info.readOnly) throw error;
      const empty = new TextEncoder().encode('<worksheet><sheetData></sheetData></worksheet>');

      return new OoxmlWorksheetPart(empty, [], this.formulas);
    }
  }

  private cloneState(state: OoxmlDocumentState): OoxmlDocumentState {
    return {
      sheets: state.sheets.map(sheet => ({ info: { ...sheet.info }, part: sheet.part, overrides: new Map(sheet.overrides) })),
      workbookChanged: state.workbookChanged,
      structureChanged: state.structureChanged,
    };
  }

  private applyOne(state: OoxmlDocumentState, edit: SpreadsheetEdit, prior: readonly SpreadsheetEdit[]): { changed: boolean; blocked?: SpreadsheetBlockedEdit } {
    if (edit.op === 'add-sheet') return this.addSheet(state, edit);
    const sheet = state.sheets.find(item => item.info.id === edit.sheetId);

    if (!sheet) return this.block(edit, 'The target sheet no longer exists');
    if (sheet.info.readOnly) return this.block(edit, 'This sheet is read-only because it contains a preserved feature', sheet.info.name);

    if (edit.op === 'set-cell') {
      if (!this.validAddress(edit.address)) return this.block(edit, 'Cell address is outside Excel worksheet limits');
      const current = this.readCellFromState(sheet, edit.address);
      if (current.unevaluated) return this.block(edit, 'This formula uses a shared or array representation that cannot be rewritten safely');
      const parsed = this.parseInput(edit.input);
      const next = current.styleRef === undefined ? parsed : { ...parsed, styleRef: current.styleRef };
      const key = sheet.part.cellKey(edit.address);
      const base = sheet.part.cells.get(sheet.part.ref(edit.address))?.cell;

      if (this.sameCell(next, current)) return { changed: false };
      if (this.sameCell(next, base)) sheet.overrides.delete(key);
      else sheet.overrides.set(key, next);

      return { changed: true };
    }
    if (edit.op === 'set-cell-result') {
      if (!this.validAddress(edit.address)) return this.block(edit, 'Cell address is outside Excel worksheet limits');
      const current = this.readCellFromState(sheet, edit.address);

      if (!current.formula) return this.block(edit, 'Only a formula cell can receive an evaluated result');
      if (current.unevaluated) return this.block(edit, 'This formula uses a shared or array representation that cannot be rewritten safely');
      if (this.sameValue(current.value, edit.value)) return { changed: false };
      if (!this.dependencies.isDownstreamOfEdit(state, sheet, edit.address, prior)) return this.block(edit, 'Formula result is not downstream of an edit in this session');
      sheet.overrides.set(sheet.part.cellKey(edit.address), { ...current, value: this.copyValue(edit.value) });

      return { changed: true };
    }
    if (edit.op === 'rename-sheet') {
      const name = edit.name.trim();

      if (!this.validSheetName(name)) return this.block(edit, 'Sheet name is invalid or empty');
      if (state.sheets.some(item => item.info.id !== sheet.info.id && item.info.name.toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US'))) {
        return this.block(edit, 'A sheet with that name already exists');
      }
      if (this.dependencies.referencesSheet(state, sheet.info.name) || this.index.hasPackageReferenceToSheet(sheet.info.name)) return this.block(edit, 'Renaming this sheet could break formulas, names, charts, or preserved references', sheet.info.name);
      if (sheet.info.name === name) return { changed: false };
      sheet.info.name = name;
      state.workbookChanged = true;

      return { changed: true };
    }
    if (edit.op === 'delete-sheet') {
      if (state.sheets.length <= 1) return this.block(edit, 'A workbook must keep at least one sheet');
      if (this.dependencies.referencesSheet(state, sheet.info.name) || this.index.hasPackageReferenceToSheet(sheet.info.name)) return this.block(edit, 'Deleting this sheet could break formulas, names, charts, or preserved references', sheet.info.name);
      const relationPart = this.index.relationshipTarget(sheet.info.partName);

      if (this.zip.hasPart(relationPart)) return this.block(edit, 'This sheet has related parts that cannot be safely detached', relationPart);
      state.sheets.splice(state.sheets.indexOf(sheet), 1);
      state.workbookChanged = true;
      state.structureChanged = true;

      return { changed: true };
    }
    if (edit.op === 'move-sheet') {
      if (!Number.isInteger(edit.index) || edit.index < 0 || edit.index >= state.sheets.length) return this.block(edit, 'Sheet order is outside the workbook');
      const currentIndex = state.sheets.indexOf(sheet);

      if (currentIndex === edit.index) return { changed: false };
      state.sheets.splice(currentIndex, 1);
      state.sheets.splice(edit.index, 0, sheet);
      state.workbookChanged = true;

      return { changed: true };
    }
    if (edit.op === 'insert-rows' || edit.op === 'delete-rows' || edit.op === 'insert-cols' || edit.op === 'delete-cols' || edit.op === 'sort-rows') {
      return this.block(edit, 'Structural cell moves are blocked until formulas and preserved ranges can be rewritten safely');
    }

    return this.block(edit, 'This OOXML package layer does not yet support the requested formatting or chart edit');
  }

  private addSheet(state: OoxmlDocumentState, edit: Extract<SpreadsheetEdit, { op: 'add-sheet' }>): { changed: boolean; blocked?: SpreadsheetBlockedEdit } {
    const name = edit.name.trim();

    if (!this.validSheetName(name)) return this.block(edit, 'Sheet name is invalid or empty');
    if (state.sheets.some(sheet => sheet.info.name.toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US'))) return this.block(edit, 'A sheet with that name already exists');
    if (!Number.isInteger(edit.index) || edit.index < 0 || edit.index > state.sheets.length) return this.block(edit, 'Sheet order is outside the workbook');
    const knownSheetIds = [...state.sheets, ...this.baseState.sheets].map(sheet => Number(sheet.info.sheetId));
    const maxId = Math.max(0, ...knownSheetIds);
    const sheetId = edit.sheetId ?? String(maxId + 1);
    const numericSheetId = Number(sheetId);

    if (!/^[1-9]\d*$/.test(sheetId) || !Number.isSafeInteger(numericSheetId) || knownSheetIds.includes(numericSheetId)) return this.block(edit, 'The caller-selected sheetId must be a unique positive integer');
    let relationshipNumber = 1;

    while (this.index.relationshipIds.includes(`rId${ relationshipNumber }`)
      || state.sheets.some(sheet => sheet.info.relationshipId === `rId${ relationshipNumber }`)) relationshipNumber++;
    let partNumber = numericSheetId;
    let partName = `xl/worksheets/sheet${ partNumber }.xml`;

    while (this.zip.hasPart(partName) || state.sheets.some(sheet => sheet.info.partName === partName)) partName = `xl/worksheets/sheet${ ++partNumber }.xml`;
    const info: OoxmlSheetInfo = {
      id: sheetId, name, sheetId, relationshipId: `rId${ relationshipNumber }`, partName,
      hidden: false, readOnly: false, originalTag: '', isNew: true,
    };
    const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData></sheetData></worksheet>';
    const part = new OoxmlWorksheetPart(new TextEncoder().encode(xml), [], this.formulas);

    state.sheets.splice(edit.index, 0, { info, part, overrides: new Map() });
    state.workbookChanged = true;
    state.structureChanged = true;

    return { changed: true };
  }

  private parseInput(input: string): SpreadsheetCell {
    if (input.startsWith('=')) return { value: { kind: 'empty' }, formula: input.slice(1) };
    if (!input) return { value: { kind: 'empty' } };
    if (/^(?:0|-[1-9]\d*|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(input)) {
      const value = Number(input);

      if (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return { value: { kind: 'number', value, raw: input } };
    }

    return { value: { kind: 'text', text: input } };
  }

  private readCellFromState(sheet: OoxmlSheetState, address: CellAddress): SpreadsheetCell {
    const key = sheet.part.cellKey(address);

    if (sheet.overrides.has(key)) return sheet.overrides.get(key) ?? { value: { kind: 'empty' } };

    return sheet.part.cells.get(sheet.part.ref(address))?.cell ?? { value: { kind: 'empty' } };
  }

  private sameCell(left: SpreadsheetCell, right: SpreadsheetCell | null | undefined): boolean {
    if (!right) return left.value.kind === 'empty' && left.formula === undefined && left.styleRef === undefined;

    return JSON.stringify(left.value) === JSON.stringify(right.value) && left.formula === right.formula && left.styleRef === right.styleRef;
  }

  private sameValue(left: CellValue, right: CellValue): boolean {
    if (left.kind !== right.kind) return false;
    if (left.kind === 'empty' || right.kind === 'empty') return true;
    if (left.kind === 'number' && right.kind === 'number') return left.value === right.value;
    if (left.kind === 'date' && right.kind === 'date') return left.serial === right.serial;
    if (left.kind === 'text' && right.kind === 'text') return left.text === right.text;
    if (left.kind === 'boolean' && right.kind === 'boolean') return left.value === right.value;
    if (left.kind === 'error' && right.kind === 'error') return left.code === right.code;

    return false;
  }

  private copyCell(cell: SpreadsheetCell): SpreadsheetCell {
    return { ...cell, value: this.copyValue(cell.value) };
  }

  private copyValue(value: CellValue): CellValue {
    return { ...value } as CellValue;
  }

  private validAddress(address: CellAddress): boolean {
    return Number.isInteger(address.row) && Number.isInteger(address.col) && address.row >= 0 && address.row < 1_048_576 && address.col >= 0 && address.col < 16_384;
  }

  private validSheetName(name: string): boolean {
    return name.length > 0 && name.length <= 31 && !/[\[\]:*?/\\]/.test(name) && !/^'|'$/.test(name);
  }

  private addressFromKey(key: string): CellAddress {
    const [row, col] = key.split(':').map(Number);

    return { row, col };
  }

  private block(edit: SpreadsheetEdit, reason: string, feature?: string): { changed: false; blocked: SpreadsheetBlockedEdit } {
    return { changed: false, blocked: { edit, reason, ...(feature ? { feature } : {}) } };
  }
}
