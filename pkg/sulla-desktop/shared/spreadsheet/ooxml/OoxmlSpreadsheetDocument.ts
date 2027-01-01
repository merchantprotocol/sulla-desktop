// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  CellAddress, CellRange, CellValue, PreservedFeature, SpreadsheetBlockedEdit, SpreadsheetCell, SpreadsheetChart,
  SpreadsheetChartSeries,
  SpreadsheetColumnWidth, SpreadsheetDocument, SpreadsheetEdit, SpreadsheetFormat, SpreadsheetSaveResult,
  SpreadsheetStylePatch, SheetSummary,
} from '../SpreadsheetContracts';
import { FormulaTextMapper } from './FormulaTextMapper';
import { OoxmlFormulaDependency } from './OoxmlFormulaDependency';
import { OoxmlChartPackage } from './OoxmlChartPackage';
import { OoxmlSpreadsheetPackageSaver } from './OoxmlSpreadsheetPackageSaver';
import { OoxmlStylesPart } from './OoxmlStylesPart';
import { OoxmlWorkbookIndex, type OoxmlDefinedName, type OoxmlSheetInfo } from './OoxmlWorkbookIndex';
import type { OoxmlTableDefinition } from './OoxmlTablePart';
import { OoxmlFormulaReferenceMapper, type OoxmlStructuralEdit } from './OoxmlFormulaReferenceMapper';
import { OoxmlWorksheetPart } from './OoxmlWorksheetPart';
import { OoxmlZipWriter } from './OoxmlZipWriter';
import { StreamingXmlTokenizer } from './StreamingXmlTokenizer';
import { XmlTextCodec } from './XmlTextCodec';

export interface OoxmlSheetState {
  info: OoxmlSheetInfo;
  part: OoxmlWorksheetPart;
  overrides: Map<string, SpreadsheetCell | null>;
  freeze: { rows: number; cols: number };
  columnWidths: Map<number, number>;
  columnHidden: Map<number, boolean>;
  mergeRanges: CellRange[];
  mergeChanged: boolean;
}

export interface OoxmlDocumentState {
  sheets: OoxmlSheetState[];
  workbookChanged: boolean;
  structureChanged: boolean;
  styles: OoxmlStylesPart | null;
  charts: SpreadsheetChart[];
  addedCharts: SpreadsheetChart[];
  fullCalcOnLoadRequired: boolean;
}

export interface OoxmlFormulaWorkbookMetadata {
  definedNames:readonly OoxmlDefinedName[];
  tables:readonly OoxmlTableDefinition[];
}

/** Workbook facade backed by immutable source bytes and a replayable ordered edit log. */
export class OoxmlSpreadsheetDocument implements SpreadsheetDocument {
  readonly format: SpreadsheetFormat;
  readonly warnings: readonly string[] = [];
  readonly preserved: readonly PreservedFeature[];
  private readonly baseState: OoxmlDocumentState;
  private readonly baseStyles: OoxmlStylesPart | null;
  private readonly chartPackage: OoxmlChartPackage;
  private readonly saver: OoxmlSpreadsheetPackageSaver;
  private readonly dependencies = new OoxmlFormulaDependency();
  private readonly staleCacheDependencies = new OoxmlFormulaDependency(false);
  private readonly sortFormulaReferences = new OoxmlFormulaReferenceMapper();
  private readonly xmlTextCodec = new XmlTextCodec();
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
    this.chartPackage = new OoxmlChartPackage(index, zip);
    this.preserved = index.preservedFeatures.map(feature => ({
      kind: feature.kind as PreservedFeature['kind'], sheet: feature.sheet, detail: feature.detail,
    }));
    this.baseStyles = index.parts.stylesBytes ? new OoxmlStylesPart(index.parts.stylesBytes) : null;
    this.baseState = this.createBaseState();
    this.state = this.cloneState(this.baseState);
    this.saver = new OoxmlSpreadsheetPackageSaver(index, zip, this.baseState, bytes, this.chartPackage);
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
        hidden: sheet.info.hidden, visibility: sheet.info.visibility, readOnly: sheet.info.readOnly,
        ...(sheet.freeze.rows || sheet.freeze.cols ? { frozen: { ...sheet.freeze } } : {}),
      };
    });
  }

  getColumnWidths(sheetId: string): readonly SpreadsheetColumnWidth[] {
    const sheet = this.state.sheets.find(item => item.info.id === sheetId);

    if (!sheet) return [];
    const widths = new Map(sheet.part.columnWidths);

    for (const [col, width] of sheet.columnWidths) widths.set(col, width);

    return [...widths.entries()].sort((left, right) => left[0] - right[0]).map(([col, width]) => ({ col, width }));
  }

  getMergedRanges(sheetId:string):readonly CellRange[] {
    const sheet = this.state.sheets.find(item => item.info.id === sheetId);

    return sheet?.mergeRanges.map(range => this.copyRange(range)) ?? [];
  }

  get charts(): readonly SpreadsheetChart[] {
    return this.state.charts.map(chart => this.copyChart(chart));
  }

  getFormulaWorkbookMetadata():OoxmlFormulaWorkbookMetadata {
    return { definedNames:this.index.definedNames, tables:this.index.tables };
  }

  downstreamFormulaCells(edits:readonly SpreadsheetEdit[] = this.editLog):ReadonlySet<string> {
    return this.dependencies.downstreamFormulaCells(this.state, edits, this.index.definedNames, this.index.tables);
  }

  formulaCellsDependingOnRepresentations():ReadonlySet<string> {
    const representedCells = new Set<string>();

    for (const sheet of this.state.sheets) {
      for (const item of this.sortableCells(this.state, sheet)) {
        if (item.cell.formulaRepresentation !== undefined) representedCells.add(this.cellIdentity(sheet.info.id, item.address));
      }
    }

    return this.dependencies.formulaCellsDependingOn(this.state, representedCells, this.index.definedNames, this.index.tables);
  }

  get edits(): readonly SpreadsheetEdit[] {
    return [...this.editLog];
  }

  get editCount():number {
    return this.editLog.length;
  }

  requireFullCalculationOnLoad():void {
    this.state.fullCalcOnLoadRequired = true;
  }

  readCell(sheetId: string, address: CellAddress): SpreadsheetCell {
    const sheet = this.state.sheets.find(item => item.info.id === sheetId);

    if (!sheet) return { value: { kind: 'empty' } };
    const key = sheet.part.cellKey(address);

    if (sheet.overrides.has(key)) return this.decorateCell(this.state, sheet.overrides.get(key) ?? { value: { kind: 'empty' } });
    const node = sheet.part.cells.get(sheet.part.ref(address));

    return node ? this.decorateCell(this.state, node.cell) : { value: { kind: 'empty' } };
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

  apply(edits: readonly SpreadsheetEdit[], allowedFormulaResults?:ReadonlySet<string>): SpreadsheetBlockedEdit[] {
    const candidate = this.cloneState(this.state);
    const accepted: SpreadsheetEdit[] = [];
    const blocked: SpreadsheetBlockedEdit[] = [];
    let downstreamFormulaCells = allowedFormulaResults;

    for (const edit of edits) {
      const prior = [...this.editLog, ...accepted];

      if (edit.op === 'set-cell-result' && !downstreamFormulaCells) {
        downstreamFormulaCells = this.dependencies.downstreamFormulaCells(candidate, prior, this.index.definedNames, this.index.tables);
      }
      const result = this.applyOne(candidate, edit, prior, downstreamFormulaCells);

      if (result.blocked) blocked.push(result.blocked);
      else if (result.changed || this.confirmsStaleFormulaResult(edit, downstreamFormulaCells)) accepted.push(edit);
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

  // An evaluator result equal to the cached value changes no cell, but when an input edit invalidated that
  // formula it still proves the cache fresh, so it is logged for the stale-cache pass to keep <v>.
  private confirmsStaleFormulaResult(edit:SpreadsheetEdit, downstream?:ReadonlySet<string>):boolean {
    if (edit.op !== 'set-cell-result' || edit.unevaluated || !downstream) return false;

    return downstream.has(this.cellIdentity(edit.sheetId, edit.address));
  }

  save(): SpreadsheetSaveResult {
    return this.saver.save(this.state, this.editLog, this.formulaCellsWithStaleCachedValues());
  }

  private formulaCellsWithStaleCachedValues():ReadonlySet<string> {
    const inputEdits:SpreadsheetEdit[] = [];
    let lastInputEdit = -1;

    for (const [index, edit] of this.editLog.entries()) {
      if (edit.op !== 'set-cell') continue;
      inputEdits.push(edit);
      lastInputEdit = index;
    }
    if (!inputEdits.length) return new Set<string>();
    const stale = new Set(this.staleCacheDependencies.downstreamFormulaCells(
      this.state,
      inputEdits,
      this.index.definedNames,
      this.index.tables,
    ));

    // A later evaluator result supersedes the invalidation; a subsequent input does not.
    for (const edit of this.editLog.slice(lastInputEdit + 1)) {
      if (edit.op !== 'set-cell-result') continue;
      const identity = this.cellIdentity(edit.sheetId, edit.address);

      if (edit.unevaluated) stale.add(identity);
      else stale.delete(identity);
    }

    return stale;
  }

  private createBaseState(): OoxmlDocumentState {
    const sheets = this.index.initialSheets.map(info => {
      const part = this.readableSheetPart(info);

      return {
        info:{ ...info }, part, overrides:new Map<string, SpreadsheetCell | null>(),
        freeze:{ rows:0, cols:0 }, columnWidths:new Map<number, number>(), columnHidden:new Map<number, boolean>(),
        mergeRanges:part.mergeRanges.map(range => this.copyRange(range)), mergeChanged:false,
      };
    });

    for (const sheet of sheets) sheet.freeze = { ...sheet.part.frozen };

    return {
      sheets, workbookChanged: false, structureChanged: false, styles: this.baseStyles?.clone() ?? OoxmlStylesPart.createDefault(),
      charts: this.chartPackage.readCharts(this.index.initialSheets), addedCharts: [], fullCalcOnLoadRequired:false,
    };
  }

  private readableSheetPart(info: OoxmlSheetInfo): OoxmlWorksheetPart {
    const bytes = this.zip.readPart(info.partName);

    try {
      return new OoxmlWorksheetPart(bytes, this.index.parts.sharedStrings, this.formulas);
    } catch (error) {
      if (!info.readOnly) throw error;
      const empty = new TextEncoder().encode('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData></sheetData></worksheet>');

      return new OoxmlWorksheetPart(empty, [], this.formulas);
    }
  }

  private cloneState(state: OoxmlDocumentState): OoxmlDocumentState {
    return {
      sheets: state.sheets.map(sheet => ({
        info: { ...sheet.info }, part: sheet.part, overrides: new Map(sheet.overrides),
        freeze: { ...sheet.freeze }, columnWidths: new Map(sheet.columnWidths), columnHidden: new Map(sheet.columnHidden),
        mergeRanges:sheet.mergeRanges.map(range => this.copyRange(range)), mergeChanged:sheet.mergeChanged,
      })),
      workbookChanged: state.workbookChanged,
      structureChanged: state.structureChanged,
      styles: state.styles?.clone() ?? null,
      charts: state.charts.map(chart => this.copyChart(chart)),
      addedCharts: state.addedCharts.map(chart => this.copyChart(chart)),
      fullCalcOnLoadRequired:state.fullCalcOnLoadRequired,
    };
  }

  private applyOne(
    state:OoxmlDocumentState,
    edit:SpreadsheetEdit,
    prior:readonly SpreadsheetEdit[],
    allowedFormulaResults?:ReadonlySet<string>,
  ):{ changed:boolean; blocked?:SpreadsheetBlockedEdit } {
    if (edit.op === 'add-sheet') return this.addSheet(state, edit);
    const sheet = state.sheets.find(item => item.info.id === edit.sheetId);

    if (!sheet) return this.block(edit, 'The target sheet no longer exists');
    if (sheet.info.readOnly) return this.block(edit, 'This sheet is read-only because it contains a preserved feature', sheet.info.name);

    if (edit.op === 'set-cell') {
      if (!this.validAddress(edit.address)) return this.block(edit, 'Cell address is outside Excel worksheet limits');
      const current = this.readCellFromState(state, sheet, edit.address);
      if (current.formulaRepresentation !== undefined) return this.block(edit, 'This formula uses a shared or array representation that cannot be rewritten safely');
      const parsed = this.parseInput(edit.input);
      const next = current.styleRef === undefined ? parsed : {
        ...parsed, styleRef: current.styleRef, ...(current.style ? { style: current.style } : {}),
      };
      const key = sheet.part.cellKey(edit.address);
      const base = sheet.part.cells.get(sheet.part.ref(edit.address))?.cell;

      if (this.sameCell(next, current)) return { changed: false };
      if (this.sameCell(next, base)) sheet.overrides.delete(key);
      else sheet.overrides.set(key, next);

      return { changed: true };
    }
    if (edit.op === 'set-cell-value') {
      if (!this.validAddress(edit.address)) return this.block(edit, 'Cell address is outside Excel worksheet limits');
      const current = this.readCellFromState(state, sheet, edit.address);
      if (current.unevaluated) return this.block(edit, 'This formula uses a shared or array representation that cannot be rewritten safely');
      const next: SpreadsheetCell = {
        value: this.copyValue(edit.value),
        ...(current.styleRef === undefined ? {} : { styleRef: current.styleRef }),
        ...(current.style === undefined ? {} : { style: current.style }),
      };
      const key = sheet.part.cellKey(edit.address);
      const base = sheet.part.cells.get(sheet.part.ref(edit.address))?.cell;
      let changed = false;

      if (!this.sameCell(next, current)) {
        if (this.sameCell(next, base)) sheet.overrides.delete(key);
        else sheet.overrides.set(key, next);
        changed = true;
      }
      if (edit.numberFormat !== undefined) {
        const styled = this.setStyle(state, sheet, {
          op: 'set-style', sheetId: edit.sheetId, range: { start: edit.address, end: edit.address }, style: { numberFormat: edit.numberFormat },
        });

        if (styled.blocked) return styled;
        changed = changed || styled.changed;
      }

      return { changed };
    }
    if (edit.op === 'set-cell-result') {
      if (!this.validAddress(edit.address)) return this.block(edit, 'Cell address is outside Excel worksheet limits');
      const current = this.readCellFromState(state, sheet, edit.address);

      if (current.formula === undefined
        && current.formulaSharedIndex === undefined) return this.block(edit, 'Only a formula cell can receive an evaluated result');
      // A result equal to the cached value is a no-op, even for shared/array formulas, so an unedited file stays byte-identical.
      if (this.sameValue(current.value, edit.value)
        && (edit.unevaluated === undefined || Boolean(current.unevaluated) === edit.unevaluated)) return { changed: false };
      if (current.formulaRepresentation !== undefined) return this.block(edit, 'This formula uses a shared or array representation that cannot be rewritten safely');
      const downstream = allowedFormulaResults
        ? allowedFormulaResults.has(this.cellIdentity(sheet.info.id, edit.address))
        : this.dependencies.isDownstreamOfEdit(state, sheet, edit.address, prior, this.index.definedNames, this.index.tables);

      if (!downstream) {
        return this.block(edit, 'Formula result is not downstream of an edit in this session');
      }
      sheet.overrides.set(sheet.part.cellKey(edit.address), {
        ...current,
        value:this.copyValue(edit.value),
        ...(edit.unevaluated ? { unevaluated:true } : { unevaluated:undefined }),
      });

      return { changed: true };
    }
    if (edit.op === 'rename-sheet') {
      const name = edit.name.trim();

      if (!this.validSheetName(name)) return this.block(edit, 'Sheet name is invalid or empty');
      if (state.sheets.some(item => item.info.id !== sheet.info.id && item.info.name.toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US'))) {
        return this.block(edit, 'A sheet with that name already exists');
      }
      if (this.dependencies.referencesSheet(state, sheet.info.name) || this.index.hasDefinedNameReferenceToSheet(sheet.info.id, sheet.info.name)) {
        return this.block(edit, 'This sheet is referenced by a formula or named range and cannot be renamed safely.', sheet.info.name);
      }
      if (this.index.hasPackageReferenceToSheet(sheet.info.name)) return this.block(edit, 'This sheet is referenced by a chart or preserved workbook feature and cannot be renamed safely.', sheet.info.name);
      if (sheet.info.name === name) return { changed: false };
      sheet.info.name = name;
      state.workbookChanged = true;

      return { changed: true };
    }
    if (edit.op === 'set-sheet-visibility' || edit.op === 'set-sheet-state') {
      const visibility = edit.op === 'set-sheet-visibility' ? edit.visibility : edit.state;

      if (!['visible', 'hidden', 'veryHidden'].includes(visibility)) return this.block(edit, 'Sheet visibility must be visible, hidden, or veryHidden', sheet.info.name);
      if (sheet.info.visibility === visibility) return { changed: false };
      sheet.info.visibility = visibility;
      sheet.info.hidden = visibility !== 'visible';
      state.workbookChanged = true;

      return { changed: true };
    }
    if (edit.op === 'delete-sheet') {
      if (state.sheets.length <= 1) return this.block(edit, 'A workbook must keep at least one sheet');
      if (state.charts.some(chart => chart.sheetId === sheet.info.id || chart.series.some(series => series.sheetId === sheet.info.id))) {
        return this.block(edit, 'This sheet hosts or feeds chart data that cannot be safely detached', sheet.info.name);
      }
      if (this.dependencies.referencesSheet(state, sheet.info.name) || this.index.hasDefinedNameReferenceToSheet(sheet.info.id, sheet.info.name)) {
        return this.block(edit, 'This sheet is referenced by a formula or named range and cannot be deleted safely.', sheet.info.name);
      }
      if (this.index.hasPackageReferenceToSheet(sheet.info.name)) return this.block(edit, 'This sheet is referenced by a chart or preserved workbook feature and cannot be deleted safely.', sheet.info.name);
      const relationPart = this.index.relationshipTarget(sheet.info.partName);

      if (this.zip.hasPart(relationPart)) return this.block(edit, 'This sheet has related parts that cannot be safely detached', relationPart);
      const remainingSheets = state.sheets.filter(item => item !== sheet);
      const positionError = this.sheetPositionError(remainingSheets);

      if (positionError) return this.block(edit, positionError, sheet.info.name);
      state.sheets.splice(state.sheets.indexOf(sheet), 1);
      state.workbookChanged = true;
      state.structureChanged = true;

      return { changed: true };
    }
    if (edit.op === 'move-sheet') {
      if (!Number.isInteger(edit.index) || edit.index < 0 || edit.index >= state.sheets.length) return this.block(edit, 'Sheet order is outside the workbook');
      const currentIndex = state.sheets.indexOf(sheet);

      if (currentIndex === edit.index) return { changed: false };
      const reorderedSheets = [...state.sheets];
      reorderedSheets.splice(currentIndex, 1);
      reorderedSheets.splice(edit.index, 0, sheet);
      const positionError = this.sheetPositionError(reorderedSheets);

      if (positionError) return this.block(edit, positionError, sheet.info.name);
      state.sheets.splice(0, state.sheets.length, ...reorderedSheets);
      state.workbookChanged = true;

      return { changed: true };
    }
    if (edit.op === 'set-style') return this.setStyle(state, sheet, edit);
    if (edit.op === 'set-col-width') return this.setColumnWidth(sheet, edit);
    if (edit.op === 'set-col-hidden') return this.setColumnHidden(sheet, edit);
    if (edit.op === 'set-freeze') return this.setFreeze(sheet, edit);
    if (edit.op === 'merge' || edit.op === 'unmerge') return this.applyMergeEdit(state, sheet, edit);
    if (edit.op === 'add-chart') return this.addChart(state, sheet, edit);
    if (edit.op === 'sort-rows') return this.sortRows(state, sheet, edit);
    if (edit.op === 'insert-rows' || edit.op === 'delete-rows' || edit.op === 'insert-cols' || edit.op === 'delete-cols') {
      return this.applyStructuralCellEdit(state, sheet, edit);
    }

    return this.block(edit, 'This OOXML package layer does not yet support the requested formatting or chart edit');
  }

  private addChart(
    state: OoxmlDocumentState,
    host: OoxmlSheetState,
    edit: Extract<SpreadsheetEdit, { op: 'add-chart' }>,
  ): { changed: boolean; blocked?: SpreadsheetBlockedEdit } {
    if (!this.validChartRange(edit.chart.dataRange)) return this.block(edit, 'Chart data range is outside Excel worksheet limits', host.info.name);
    if ((edit.chart.dataRange.end.row - edit.chart.dataRange.start.row + 1) * (edit.chart.dataRange.end.col - edit.chart.dataRange.start.col + 1) > 250_000) {
      return this.block(edit, 'Chart data range exceeds the safe 250,000-cell limit', host.info.name);
    }
    if (!this.validAddress(edit.chart.anchor)) return this.block(edit, 'Chart anchor is outside Excel worksheet limits', host.info.name);
    if (!['bar', 'line', 'pie'].includes(edit.chart.type)) return this.block(edit, 'Only bar, line, and pie charts are supported', host.info.name);
    if (edit.chart.title !== undefined && (typeof edit.chart.title !== 'string' || edit.chart.title.length > 255
      || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(edit.chart.title))) {
      return this.block(edit, 'Chart titles must be text with at most 255 characters', host.info.name);
    }
    const unsupported = this.chartPackage.canAddToSheet(host.info.id);

    if (unsupported) return this.block(edit, unsupported, host.info.name);
    const series = edit.chart.series;

    if (!series?.length) return this.block(edit, 'A chart needs at least one category/value series', host.info.name);
    if (edit.chart.type === 'pie' && series.length !== 1) return this.block(edit, 'A pie chart supports exactly one series', host.info.name);
    if (series.length > 100) return this.block(edit, 'A chart can contain at most 100 series', host.info.name);
    for (const item of series) {
      const source = state.sheets.find(candidate => candidate.info.id === item.sheetId);

      if (!source) return this.block(edit, 'Chart series references a sheet that no longer exists', host.info.name);
      if (typeof item.name !== 'string' || item.name.length > 255 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(item.name)) {
        return this.block(edit, 'Chart series names must be valid text of at most 255 characters', host.info.name);
      }
      if (!this.validChartRange(item.categoryRange) || !this.validChartRange(item.valueRange)) {
        return this.block(edit, 'Chart category and value ranges must be valid Excel ranges', host.info.name);
      }
      if (this.chartRangeLength(item.categoryRange) > 250_000 || this.chartRangeLength(item.valueRange) > 250_000) {
        return this.block(edit, 'Each chart series is limited to 250,000 points', host.info.name);
      }
      if (!this.chartVector(item.categoryRange) || !this.chartVector(item.valueRange)
        || this.chartRangeLength(item.categoryRange) !== this.chartRangeLength(item.valueRange)) {
        return this.block(edit, 'Each chart series needs matching one-dimensional category and value ranges', host.info.name);
      }
      if (item.titleRange && (!this.validChartRange(item.titleRange) || item.titleRange.start.row !== item.titleRange.end.row || item.titleRange.start.col !== item.titleRange.end.col)) {
        return this.block(edit, 'Chart series title references must be one cell', host.info.name);
      }
    }
    const chart: SpreadsheetChart = {
      id: this.chartPackage.nextChartPartName(state.charts),
      sheetId: host.info.id,
      type: edit.chart.type,
      ...(edit.chart.title?.trim() ? { title: edit.chart.title.trim() } : {}),
      dataRange: this.copyRange(edit.chart.dataRange),
      anchor: { ...edit.chart.anchor },
      series: series.map(item => this.copyChartSeries(item)),
    };

    state.charts.push(chart);
    state.addedCharts.push(chart);

    return { changed: true };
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
      hidden: false, visibility: 'visible', readOnly: false, originalTag: '', isNew: true,
    };
    const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData></sheetData></worksheet>';
    const part = new OoxmlWorksheetPart(new TextEncoder().encode(xml), [], this.formulas);
    const newSheet: OoxmlSheetState = {
      info, part, overrides: new Map(), freeze: { rows: 0, cols: 0 }, columnWidths: new Map(), columnHidden: new Map(), mergeRanges:[], mergeChanged:false,
    };
    const nextSheets = [...state.sheets];

    nextSheets.splice(edit.index, 0, newSheet);
    const positionError = this.sheetPositionError(nextSheets);

    if (positionError) return this.block(edit, positionError);
    state.sheets.splice(0, state.sheets.length, ...nextSheets);
    state.workbookChanged = true;
    state.structureChanged = true;

    return { changed: true };
  }

  private applyStructuralCellEdit(
    state:OoxmlDocumentState,
    target:OoxmlSheetState,
    edit:OoxmlStructuralEdit,
  ):{ changed:boolean; blocked?:SpreadsheetBlockedEdit } {
    if (target.mergeRanges.length) return this.block(edit, 'Unmerge this worksheet before inserting or deleting rows or columns.', target.info.name);
    const rowOperation = edit.op.endsWith('rows');
    const limit = rowOperation ? 1_048_576 : 16_384;

    if (!Number.isInteger(edit.index) || !Number.isInteger(edit.count) || edit.index < 0 || edit.count < 1
      || edit.index + edit.count > limit) {
      return this.block(edit, `The requested ${ rowOperation ? 'row' : 'column' } range is outside Excel worksheet limits`, target.info.name);
    }
    if (this.index.hasDefinedNameReferenceToSheet(target.info.id, target.info.name)) {
      return this.block(edit, 'This worksheet is referenced by a named range that cannot be shifted safely.', target.info.name);
    }
    if (this.index.hasExternalPackageReferenceToSheet(target.info.name)) {
      return this.block(edit, 'A chart or preserved workbook feature references this worksheet; the structural edit was refused to avoid changing saved data.', target.info.name);
    }

    let changed = false;

    try {
      for (const sheet of state.sheets) {
        const materialized = sheet.part.write(sheet.overrides, sheet.freeze, sheet.columnWidths, undefined, sheet.columnHidden);
        const source = new OoxmlWorksheetPart(materialized, this.index.parts.sharedStrings, this.formulas);

        if (sheet !== target) {
          const unsupported = source.structuralEditBlockReason(edit);

          if (unsupported) return this.block(edit, unsupported, sheet.info.name);
          if (sheet.info.readOnly) {
            if (this.index.hasSheetPartReferenceToSheet(sheet.info.partName, target.info.name)) {
              return this.block(edit, 'A read-only worksheet refers to this sheet; the structural edit was refused to preserve its references.', sheet.info.name);
            }
            continue;
          }
        }
        const result = source.rewriteForStructuralEdit(edit, target.info.name, sheet.info.name, sheet === target);

        if (result.blocked) return this.block(edit, result.blocked, sheet.info.name);
        if (!result.changed) continue;
        sheet.part = new OoxmlWorksheetPart(result.bytes, this.index.parts.sharedStrings, this.formulas);
        sheet.overrides.clear();
        sheet.freeze = { ...sheet.part.frozen };
        sheet.columnWidths.clear();
        sheet.columnHidden.clear();
        changed = true;
      }
    }
    catch (error) {
      return this.block(edit, error instanceof Error ? error.message : 'The OOXML structural edit could not be written safely.', target.info.name);
    }

    return { changed };
  }

  private sortRows(
    state:OoxmlDocumentState,
    target:OoxmlSheetState,
    edit:Extract<SpreadsheetEdit, { op:'sort-rows' }>,
  ):{ changed:boolean; blocked?:SpreadsheetBlockedEdit } {
    const rowCount = this.rowCount(target);
    const columnCount = this.columnCount(target);
    const startRow = edit.range.start.row;
    const endRow = edit.range.end.row;
    const rowTotal = endRow - startRow + 1;

    if (!this.validRange(edit.range) || startRow < 1 || endRow >= rowCount || !rowTotal
      || edit.range.start.col !== 0 || edit.range.end.col < columnCount - 1
      || rowTotal * columnCount > 250_000 || edit.order.length !== rowTotal) {
      return this.block(edit, 'Sort must cover complete data rows below the header and stay within the safe 250,000-cell limit.', target.info.name);
    }
    if (this.hasCellAnchoredWorksheetElement(target.info.partName) || this.hasCellAnchoredFeatureRelationship(target.info.partName)) {
      return this.block(edit, "Sorting this sheet would move notes, links or validation rules out of place, so it's blocked.", target.info.name);
    }
    if (target.part.hasUnsupportedMergeData) {
      return this.block(edit, 'This worksheet contains merged ranges that cannot be sorted safely.', target.info.name);
    }
    if (target.mergeRanges.some(range => this.rangesIntersect(range, edit.range))) {
      return this.block(edit, 'Sorting rows that intersect a merged cell is blocked. Unmerge the cells before sorting.', target.info.name);
    }
    const seen = new Set<number>();
    const newRowForOld = new Map<number, number>();

    for (const [destination, source] of edit.order.entries()) {
      if (!Number.isInteger(source) || source < startRow || source > endRow || seen.has(source)) {
        return this.block(edit, 'The sort order must contain each data row in the selected range exactly once.', target.info.name);
      }
      seen.add(source);
      newRowForOld.set(source, startRow + destination);
    }

    const formulaRewrites = new Map<string, string>();
    const sheetNames = state.sheets.map((candidate:OoxmlSheetState) => candidate.info.name);

    for (const sheet of state.sheets) {
      for (const item of this.sortableCells(state, sheet)) {
        const cell = item.cell;
        const moved = sheet === target && item.address.row >= startRow && item.address.row <= endRow;

        if (cell.formulaSharedIndex !== undefined || cell.formulaRepresentation !== undefined) {
          if (moved) return this.block(edit, 'A shared or array formula is inside the rows being sorted and cannot be moved safely.', sheet.info.name);
          continue;
        }
        if (cell.formula === undefined) continue;
        const rewritten = this.sortFormulaReferences.rewriteForRowSort(
          cell.formula,
          sheet.info.name,
          target.info.name,
          startRow,
          endRow,
          newRowForOld,
          sheetNames,
        );

        if (rewritten.blocked) return this.block(edit, rewritten.blocked, sheet.info.name);
        if (rewritten.formula !== cell.formula) {
          if (sheet.info.readOnly) return this.block(edit, 'A read-only worksheet contains a formula that references rows being sorted.', sheet.info.name);
          formulaRewrites.set(this.cellIdentity(sheet.info.id, item.address), rewritten.formula);
        }
      }
    }

    const sourceRows = new Map<number, SpreadsheetCell[]>();

    for (let row = startRow; row <= endRow; row++) {
      sourceRows.set(row, Array.from({ length:columnCount }, (_, col) => this.readCellFromState(state, target, { row, col })));
    }
    const nextOverrides = new Map(target.overrides);

    for (const [destinationOffset, sourceRow] of edit.order.entries()) {
      const destination = startRow + destinationOffset;
      const cells = sourceRows.get(sourceRow) ?? [];

      for (let col = 0; col < columnCount; col++) {
        const cell = this.copyCell(cells[col] ?? { value:{ kind:'empty' } });
        const rewritten = formulaRewrites.get(this.cellIdentity(target.info.id, { row:sourceRow, col }));
        const moved = rewritten === undefined ? cell : { ...cell, formula:rewritten };
        const key = target.part.cellKey({ row:destination, col });
        const base = target.part.cells.get(target.part.ref({ row:destination, col }))?.cell;
        const shouldRemove = moved.value.kind === 'empty' && moved.formula === undefined
          && moved.formulaSharedIndex === undefined && moved.styleRef === undefined;

        if (shouldRemove) {
          if (base) nextOverrides.set(key, null);
          else nextOverrides.delete(key);
        }
        else if (this.sameCell(moved, base)) nextOverrides.delete(key);
        else nextOverrides.set(key, moved);
      }
    }

    for (const sheet of state.sheets) {
      for (const item of this.sortableCells(state, sheet)) {
        if (sheet === target && item.address.row >= startRow && item.address.row <= endRow) continue;
        const formula = formulaRewrites.get(this.cellIdentity(sheet.info.id, item.address));

        if (formula === undefined) continue;
        const next = { ...this.copyCell(item.cell), formula };
        const key = sheet.part.cellKey(item.address);
        const base = sheet.part.cells.get(sheet.part.ref(item.address))?.cell;

        if (sheet === target) {
          if (this.sameCell(next, base)) nextOverrides.delete(key);
          else nextOverrides.set(key, next);
        } else if (!sheet.info.readOnly) {
          if (this.sameCell(next, base)) sheet.overrides.delete(key);
          else sheet.overrides.set(key, next);
        }
      }
    }

    target.overrides = nextOverrides;

    return { changed:true };
  }

  private hasCellAnchoredWorksheetElement(sheetPartName:string):boolean {
    if (!this.zip.hasPart(sheetPartName)) return false;
    const anchored = new Set(['conditionalFormatting', 'dataValidations', 'dataValidation', 'hyperlinks', 'hyperlink', 'legacyDrawing']);
    const tokenizer = new StreamingXmlTokenizer(this.xmlTextCodec.decode(this.zip.readPart(sheetPartName)));
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && anchored.has(token.localName)) return true;
    }

    return false;
  }

  private hasCellAnchoredFeatureRelationship(sheetPartName:string):boolean {
    const relationshipPart = this.index.relationshipTarget(sheetPartName);

    if (!this.zip.hasPart(relationshipPart)) return false;
    const tokenizer = new StreamingXmlTokenizer(this.xmlTextCodec.decode(this.zip.readPart(relationshipPart)));
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind !== 'start' || token.localName !== 'Relationship') continue;
      const type = (token.attributes.Type ?? '').toLocaleLowerCase('en-US');

      if (type.endsWith('/hyperlink') || type.endsWith('/comments') || type.includes('/threadedcomment')) return true;
    }

    return false;
  }

  private sortableCells(state:OoxmlDocumentState, sheet:OoxmlSheetState):Array<{ address:CellAddress; cell:SpreadsheetCell }> {
    const cells = new Map<string, { address:CellAddress; cell:SpreadsheetCell }>();

    for (const node of sheet.part.cells.values()) cells.set(sheet.part.cellKey(node.address), {
      address:node.address,
      cell:this.readCellFromState(state, sheet, node.address),
    });
    for (const [key, cell] of sheet.overrides) {
      if (!cell) cells.delete(key);
      else cells.set(key, { address:this.addressFromKey(key), cell:this.readCellFromState(state, sheet, this.addressFromKey(key)) });
    }

    return [...cells.values()];
  }

  private rowCount(sheet:OoxmlSheetState):number {
    let count = sheet.part.rowCount;

    for (const [key, cell] of sheet.overrides) {
      if (!cell) continue;
      const [row] = key.split(':').map(Number);

      count = Math.max(count, row + 1);
    }

    return count;
  }

  private columnCount(sheet:OoxmlSheetState):number {
    let count = sheet.part.colCount;

    for (const [key, cell] of sheet.overrides) {
      if (!cell) continue;
      const [, col] = key.split(':').map(Number);

      count = Math.max(count, col + 1);
    }

    return count;
  }

  private cellIdentity(sheetId:string, address:CellAddress):string {
    return `${ sheetId }:${ address.row }:${ address.col }`;
  }

  private setStyle(
    state: OoxmlDocumentState,
    sheet: OoxmlSheetState,
    edit: Extract<SpreadsheetEdit, { op: 'set-style' }>,
  ): { changed: boolean; blocked?: SpreadsheetBlockedEdit } {
    if (!this.validRange(edit.range)) return this.block(edit, 'Style range is outside Excel worksheet limits');
    const rows = edit.range.end.row - edit.range.start.row + 1;
    const cols = edit.range.end.col - edit.range.start.col + 1;

    if (rows * cols > 250_000) return this.block(edit, 'Style range exceeds the safe 250,000-cell edit limit');
    if (!state.styles) return this.block(edit, 'This workbook has no linked styles part, so formatting cannot be written without changing unrelated package parts', sheet.info.name);
    if (!this.validStylePatch(edit.style)) return this.block(edit, 'Style values must use supported properties and valid color/number-format values');
    let changed = false;

    try {
      for (let row = edit.range.start.row; row <= edit.range.end.row; row++) {
        for (let col = edit.range.start.col; col <= edit.range.end.col; col++) {
          const address = { row, col };
          const current = this.readCellFromState(state, sheet, address);
          const styleRef = current.styleRef ?? 0;
          const edges = edit.style.border === 'outer' ? {
            top: row === edit.range.start.row,
            right: col === edit.range.end.col,
            bottom: row === edit.range.end.row,
            left: col === edit.range.start.col,
          } : undefined;
          const nextStyleRef = state.styles.applyPatch(styleRef, edit.style, edges);

          if (nextStyleRef === styleRef) continue;
          const next: SpreadsheetCell = { ...current, styleRef: nextStyleRef, style: state.styles.readStyle(nextStyleRef) };
          const key = sheet.part.cellKey(address);
          const base = sheet.part.cells.get(sheet.part.ref(address))?.cell;

          if (this.sameCell(next, base)) sheet.overrides.delete(key);
          else sheet.overrides.set(key, next);
          changed = true;
        }
      }
    }
    catch (error) {
      return this.block(edit, error instanceof Error ? error.message : 'Unable to create a safe cell style', sheet.info.name);
    }

    return { changed };
  }

  private setColumnWidth(
    sheet: OoxmlSheetState,
    edit: Extract<SpreadsheetEdit, { op: 'set-col-width' }>,
  ): { changed: boolean; blocked?: SpreadsheetBlockedEdit } {
    if (!Number.isInteger(edit.col) || edit.col < 0 || edit.col >= 16_384) return this.block(edit, 'Column is outside Excel worksheet limits');
    if (!Number.isFinite(edit.width) || edit.width < 6 || edit.width > 1_790) return this.block(edit, 'Column width must be between 6 and 1,790 layout pixels');
    if (!sheet.part.canSetColumnWidth(edit.col)) return this.block(edit, 'Overlapping OOXML column definitions make this width edit ambiguous', sheet.info.name);
    const originalWidth = sheet.part.columnWidth(edit.col) ?? sheet.part.defaultColumnWidth;
    const currentWidth = sheet.columnWidths.get(edit.col) ?? originalWidth;

    if (currentWidth === edit.width) return { changed: false };
    if (edit.width === originalWidth) sheet.columnWidths.delete(edit.col);
    else sheet.columnWidths.set(edit.col, edit.width);

    return { changed: true };
  }

  private setColumnHidden(
    sheet: OoxmlSheetState,
    edit: Extract<SpreadsheetEdit, { op: 'set-col-hidden' }>,
  ): { changed: boolean; blocked?: SpreadsheetBlockedEdit } {
    if (!Number.isInteger(edit.col) || edit.col < 0 || edit.col >= 16_384) return this.block(edit, 'Column is outside Excel worksheet limits');
    const current = sheet.columnHidden.get(edit.col) ?? sheet.part.columnHidden.get(edit.col) ?? false;

    if (current === edit.hidden) return { changed: false };
    if (!sheet.part.canSetColumnWidth(edit.col)) return this.block(edit, 'Overlapping OOXML column definitions make this visibility edit ambiguous', sheet.info.name);
    sheet.columnHidden.set(edit.col, edit.hidden);

    return { changed: true };
  }

  private setFreeze(
    sheet: OoxmlSheetState,
    edit: Extract<SpreadsheetEdit, { op: 'set-freeze' }>,
  ): { changed: boolean; blocked?: SpreadsheetBlockedEdit } {
    if (!Number.isInteger(edit.rows) || edit.rows < 0 || edit.rows >= 1_048_576
      || !Number.isInteger(edit.cols) || edit.cols < 0 || edit.cols >= 16_384) {
      return this.block(edit, 'Frozen row and column counts must be within Excel worksheet limits', sheet.info.name);
    }
    if (sheet.freeze.rows === edit.rows && sheet.freeze.cols === edit.cols) return { changed: false };
    sheet.freeze = { rows: edit.rows, cols: edit.cols };

    return { changed: true };
  }

  private validStylePatch(style: SpreadsheetStylePatch): boolean {
    const supported = ['bold', 'italic', 'underline', 'fontColor', 'fillColor', 'border', 'numberFormat', 'horizontalAlign', 'verticalAlign', 'wrap'];

    if (!style || !Object.keys(style).length || Object.keys(style).some(key => !supported.includes(key))) return false;
    if (style.bold !== undefined && typeof style.bold !== 'boolean') return false;
    if (style.italic !== undefined && typeof style.italic !== 'boolean') return false;
    if (style.underline !== undefined && typeof style.underline !== 'boolean') return false;
    if (style.wrap !== undefined && typeof style.wrap !== 'boolean') return false;
    if (style.fontColor !== undefined && !/^#[\da-f]{6}$/i.test(style.fontColor)) return false;
    if (style.fillColor !== undefined && !/^#[\da-f]{6}$/i.test(style.fillColor)) return false;
    if (style.numberFormat !== undefined && (!style.numberFormat || style.numberFormat.length > 255)) return false;
    if (style.border !== undefined && !['none', 'all', 'outer', 'bottom'].includes(style.border)) return false;
    if (style.horizontalAlign !== undefined && !['left', 'center', 'right'].includes(style.horizontalAlign)) return false;
    if (style.verticalAlign !== undefined && !['top', 'middle', 'bottom'].includes(style.verticalAlign)) return false;

    return true;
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

  private readCellFromState(state: OoxmlDocumentState, sheet: OoxmlSheetState, address: CellAddress): SpreadsheetCell {
    const key = sheet.part.cellKey(address);

    if (sheet.overrides.has(key)) return this.decorateCell(state, sheet.overrides.get(key) ?? { value: { kind: 'empty' } });

    return this.decorateCell(state, sheet.part.cells.get(sheet.part.ref(address))?.cell ?? { value: { kind: 'empty' } });
  }

  private decorateCell(state: OoxmlDocumentState, cell: SpreadsheetCell): SpreadsheetCell {
    const copy = this.copyCell(cell);

    return state.styles && cell.styleRef !== undefined ? { ...copy, style: state.styles.readStyle(cell.styleRef) } : copy;
  }

  private sameCell(left: SpreadsheetCell, right: SpreadsheetCell | null | undefined): boolean {
    if (!right) return left.value.kind === 'empty' && left.formula === undefined
      && left.formulaSharedIndex === undefined && left.styleRef === undefined;

    return JSON.stringify(left.value) === JSON.stringify(right.value) && left.formula === right.formula
      && left.formulaSharedIndex === right.formulaSharedIndex && left.formulaRepresentation === right.formulaRepresentation
      && left.unevaluated === right.unevaluated && left.styleRef === right.styleRef;
  }

  private sameValue(left: CellValue, right: CellValue): boolean {
    if (left.kind === 'date' && right.kind === 'number') return left.serial === right.value;
    if (left.kind === 'number' && right.kind === 'date') return left.value === right.serial;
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
    return {
      ...cell,
      value: this.copyValue(cell.value),
      ...(cell.style ? {
        style: {
          ...cell.style,
          ...(cell.style.borderEdges ? { borderEdges: { ...cell.style.borderEdges } } : {}),
          ...(cell.style.borderColors ? { borderColors: { ...cell.style.borderColors } } : {}),
        },
      } : {}),
    };
  }

  private copyValue(value: CellValue): CellValue {
    return { ...value } as CellValue;
  }

  private validAddress(address: CellAddress): boolean {
    return Number.isInteger(address.row) && Number.isInteger(address.col) && address.row >= 0 && address.row < 1_048_576 && address.col >= 0 && address.col < 16_384;
  }

  private validChartRange(range: CellRange): boolean {
    return !!range && this.validAddress(range.start) && this.validAddress(range.end)
      && range.start.row <= range.end.row && range.start.col <= range.end.col;
  }

  private validRange(range: CellRange): boolean {
    return this.validChartRange(range);
  }

  private applyMergeEdit(
    state:OoxmlDocumentState,
    sheet:OoxmlSheetState,
    edit:Extract<SpreadsheetEdit, { op:'merge' | 'unmerge' }>,
  ):{ changed:boolean; blocked?:SpreadsheetBlockedEdit } {
    if (sheet.part.hasUnsupportedMergeData) return this.block(edit, 'This worksheet contains merged ranges that cannot be rewritten safely.', sheet.info.name);
    if (!this.validRange(edit.range)) return this.block(edit, 'Merged cell range is outside Excel worksheet limits.', sheet.info.name);

    if (edit.op === 'unmerge') {
      const next = sheet.mergeRanges.filter(range => !this.rangesIntersect(range, edit.range));

      if (next.length === sheet.mergeRanges.length) return { changed:false };
      sheet.mergeRanges = next;
      sheet.mergeChanged = !this.sameMergeRanges(sheet.mergeRanges, sheet.part.mergeRanges);
      return { changed:true };
    }
    const rows = edit.range.end.row - edit.range.start.row + 1;
    const columns = edit.range.end.col - edit.range.start.col + 1;

    if (rows === 1 && columns === 1) return this.block(edit, 'Select at least two cells before merging.', sheet.info.name);
    if (rows * columns > 250_000) return this.block(edit, 'A merged range is limited to 250,000 cells.', sheet.info.name);
    const existing = sheet.mergeRanges.find(range => this.sameRange(range, edit.range));

    if (existing) return { changed:false };
    if (sheet.mergeRanges.some(range => this.rangesIntersect(range, edit.range))) {
      return this.block(edit, 'The selected range overlaps existing merged cells. Unmerge them before creating a new merge.', sheet.info.name);
    }
    for (let row = edit.range.start.row; row <= edit.range.end.row; row++) {
      for (let col = edit.range.start.col; col <= edit.range.end.col; col++) {
        if (row === edit.range.start.row && col === edit.range.start.col) continue;
        const cell = this.readCellFromState(state, sheet, { row, col });

        if (cell.formula !== undefined || cell.formulaSharedIndex !== undefined || cell.value.kind !== 'empty') {
          return this.block(edit, 'Move or clear every value outside the top-left cell before merging; merging would discard those cells.', sheet.info.name);
        }
      }
    }
    sheet.mergeRanges = [...sheet.mergeRanges, this.copyRange(edit.range)];
    sheet.mergeChanged = !this.sameMergeRanges(sheet.mergeRanges, sheet.part.mergeRanges);
    return { changed:true };
  }

  private sameRange(left:CellRange, right:CellRange):boolean {
    return left.start.row === right.start.row && left.start.col === right.start.col
      && left.end.row === right.end.row && left.end.col === right.end.col;
  }

  private rangesIntersect(left:CellRange, right:CellRange):boolean {
    return left.start.row <= right.end.row && left.end.row >= right.start.row
      && left.start.col <= right.end.col && left.end.col >= right.start.col;
  }

  private sameMergeRanges(left:readonly CellRange[], right:readonly CellRange[]):boolean {
    return left.length === right.length && left.every(range => right.some(candidate => this.sameRange(range, candidate)));
  }

  private chartVector(range: CellRange): boolean {
    return range.start.row === range.end.row || range.start.col === range.end.col;
  }

  private chartRangeLength(range: CellRange): number {
    return Math.max(range.end.row - range.start.row + 1, range.end.col - range.start.col + 1);
  }

  private copyRange(range: CellRange): CellRange {
    return { start: { ...range.start }, end: { ...range.end } };
  }

  private copyChartSeries(series: SpreadsheetChartSeries): SpreadsheetChartSeries {
    return {
      ...series,
      categoryRange: this.copyRange(series.categoryRange),
      valueRange: this.copyRange(series.valueRange),
      ...(series.titleRange ? { titleRange: this.copyRange(series.titleRange) } : {}),
    };
  }

  private copyChart(chart: SpreadsheetChart): SpreadsheetChart {
    return {
      ...chart,
      dataRange: this.copyRange(chart.dataRange),
      anchor: { ...chart.anchor },
      series: chart.series.map(item => this.copyChartSeries(item)),
    };
  }

  private sheetPositionError(sheets: readonly OoxmlSheetState[]): string | null {
    try {
      this.index.validateSheetPositions(sheets.map(sheet => sheet.info));

      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Workbook sheet positions cannot be updated safely';
    }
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
