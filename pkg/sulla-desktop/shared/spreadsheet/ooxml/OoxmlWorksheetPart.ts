// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellAddress, CellRange, CellValue, SpreadsheetCell } from '../SpreadsheetContracts';
import { FormulaTextMapper } from './FormulaTextMapper';
import { OoxmlFormulaReferenceMapper, type OoxmlStructuralEdit } from './OoxmlFormulaReferenceMapper';
import { StreamingXmlTokenizer, type XmlToken } from './StreamingXmlTokenizer';
import { XmlTextCodec } from './XmlTextCodec';

export interface OoxmlCellNode {
  ref: string;
  address: CellAddress;
  cell: SpreadsheetCell;
  raw: string;
  openingTag: string;
  closingName: string;
  start: number;
  end: number;
  selfClosing: boolean;
}

interface OoxmlRowNode { index: number; start: number; closeStart: number; end: number; openingTag: string; closingName: string; selfClosing: boolean }
interface OoxmlColumnNode { min: number; max: number; start: number; end: number; raw: string; selfClosing: boolean; width?: number; hidden?: boolean }
interface OoxmlElement { name: string; start: number; openEnd: number; closeStart: number; end: number; openTag: string; selfClosing: boolean }
interface MutableCell {
  token: XmlToken;
  address: CellAddress | null;
  formula: string;
  hasFormula: boolean;
  formulaType?: string;
  formulaSharedIndex?: string;
  value: string;
  hasValue: boolean;
  inlineText: string;
  target: 'formula' | 'value' | 'inline' | null;
}
interface StructuralRewriteResult { bytes:Uint8Array; changed:boolean; blocked?:string }

/** Parses and narrowly patches one worksheet XML part with a streaming tokenizer. */
export class OoxmlWorksheetPart {
  readonly xml: string;
  readonly originalBytes: Uint8Array;
  readonly cells = new Map<string, OoxmlCellNode>();
  readonly rows = new Map<number, OoxmlRowNode>();
  readonly columnWidths = new Map<number, number>();
  readonly columnHidden = new Map<number, boolean>();
  readonly mergeRanges: CellRange[] = [];
  readonly frozen: { rows: number; cols: number };
  hasUnsupportedMergeData = false;
  defaultColumnWidth = 64;
  rowCount = 0;
  colCount = 0;
  private readonly columnNodes: OoxmlColumnNode[] = [];
  private readonly textCodec = new XmlTextCodec();
  private readonly namespacePrefix: string;
  private sheetDataOpenEnd = -1;
  private sheetDataCloseStart = -1;
  private sheetDataSelfClosing = false;
  private sheetDataOpenTag = '';
  private sheetDataClosingName = 'sheetData';
  private dimensionTag = '';
  private editSafetyReason: string | null = null;

  constructor(
    bytes: Uint8Array,
    private readonly sharedStrings: readonly string[],
    private readonly formulas: FormulaTextMapper,
    private readonly formulaReferences = new OoxmlFormulaReferenceMapper(),
  ) {
    this.originalBytes = new Uint8Array(bytes);
    this.xml = this.textCodec.decode(bytes);
    this.namespacePrefix = this.readNamespacePrefix(this.xml, 'worksheet');
    this.parse();
    this.frozen = this.readFreeze();
  }

  cellKey(address: CellAddress): string {
    return `${ address.row }:${ address.col }`;
  }

  ref(address: CellAddress): string {
    return `${ this.columnName(address.col) }${ address.row + 1 }`;
  }

  write(
    overrides: ReadonlyMap<string, SpreadsheetCell | null>,
    freeze: { rows: number; cols: number } = this.frozen,
    columnWidthOverrides: ReadonlyMap<number, number> = new Map(),
    mergeRanges?: readonly CellRange[],
    hiddenColumnOverrides: ReadonlyMap<number, boolean> = new Map(),
    invalidatedFormulaRefs:ReadonlySet<string> = new Set<string>(),
  ): Uint8Array {
    const freezeChanged = freeze.rows !== this.frozen.rows || freeze.cols !== this.frozen.cols;
    const mergeRangesChanged = mergeRanges !== undefined && !this.sameMergeRanges(mergeRanges, this.mergeRanges);

    if (!overrides.size && !freezeChanged && !columnWidthOverrides.size && !hiddenColumnOverrides.size && !mergeRangesChanged && !invalidatedFormulaRefs.size) return new Uint8Array(this.originalBytes);
    if (this.editSafetyReason) throw new Error(this.editSafetyReason);
    const patches: Array<{ start: number; end: number; replacement: string }> = [];
    const insertions = new Map<string, Array<{ address: CellAddress; cell: SpreadsheetCell }>>();
    const finalCells = new Map(this.cells);
    const byKey = new Map([...this.cells.values()].map(node => [this.cellKey(node.address), node]));

    for (const [key, value] of overrides) {
      const node = byKey.get(key);

      if (value === null) {
        if (node) {
          patches.push({ start: node.start, end: node.end, replacement: '' });
          finalCells.delete(node.ref);
        }
        continue;
      }
      const address = node?.address ?? this.addressFromKey(key);
      const ref = node?.ref ?? this.ref(address);
      const serialized = invalidatedFormulaRefs.has(ref) && value.formula !== undefined
        ? { ...value, value:{ kind:'empty' } as const, unevaluated:true }
        : value;
      const replacement = this.serializeCell(serialized, address, node ?? null);

      if (node) patches.push({ start: node.start, end: node.end, replacement });
      else {
        const row = address.row + 1;
        const values = insertions.get(String(row)) ?? [];

        values.push({ address, cell: serialized });
        insertions.set(String(row), values);
        finalCells.set(ref, { ref, address, cell: serialized, raw: replacement, openingTag: '', closingName: 'c', start: 0, end: 0, selfClosing: false });
      }
    }

    for (const ref of invalidatedFormulaRefs) {
      const node = this.cells.get(ref);

      if (!node || (node.cell.formula === undefined && node.cell.formulaSharedIndex === undefined)
        || overrides.has(this.cellKey(node.address))) continue;
      for (const cachedValue of this.childElementsOf(node.raw, 'c', 'v')) {
        patches.push({
          start:node.start + cachedValue.start,
          end:node.start + cachedValue.end,
          replacement:'',
        });
      }
    }

    for (const [rowText, values] of insertions) {
      const rowIndex = Number(rowText);
      const row = this.rows.get(rowIndex);
      const ordered = values.sort((left, right) => left.address.col - right.address.col);
      const byPosition = new Map<number, string[]>();

      if (!row) continue;
      if (row.selfClosing) {
        const inner = ordered.map(item => this.serializeCell(item.cell, item.address, null)).join('');
        const opening = row.openingTag.replace(/\s*\/\s*>$/, '>');

        patches.push({ start: row.start, end: row.end, replacement: `${ opening }${ inner }</${ row.closingName }>` });
        continue;
      }
      for (const item of ordered) {
        const later = [...this.cells.values()]
          .filter(cell => cell.address.row + 1 === rowIndex && cell.address.col > item.address.col)
          .sort((left, right) => left.address.col - right.address.col)[0];
        const position = later?.start ?? row.closeStart;
        const list = byPosition.get(position) ?? [];

        list.push(this.serializeCell(item.cell, item.address, null));
        byPosition.set(position, list);
      }
      for (const [position, cells] of byPosition) patches.push({ start: position, end: position, replacement: cells.join('') });
    }

    const rowInsertions = new Map<number, Array<{ rowIndex: number; xml: string }>>();

    for (const [rowText, values] of insertions) {
      const rowIndex = Number(rowText);

      if (this.rows.has(rowIndex)) continue;
      const rowName = this.elementName('row');
      const rowXml = `<${ rowName } r="${ rowIndex }">${ values.sort((left, right) => left.address.col - right.address.col).map(item => this.serializeCell(item.cell, item.address, null)).join('') }</${ rowName }>`;
      const later = [...this.rows.values()].filter(row => row.index > rowIndex).sort((left, right) => left.index - right.index)[0];
      const position = later?.start ?? this.sheetDataCloseStart;
      const existing = rowInsertions.get(position) ?? [];

      existing.push({ rowIndex, xml: rowXml });
      rowInsertions.set(position, existing);
    }
    if (rowInsertions.size && this.sheetDataCloseStart < 0) throw new Error('Worksheet is missing a sheetData closing tag');
    if (rowInsertions.size && this.sheetDataSelfClosing) {
      const rows = [...rowInsertions.values()].flat().sort((left, right) => left.rowIndex - right.rowIndex).map(row => row.xml).join('');
      const opening = this.sheetDataOpenTag.replace(/\s*\/\s*>$/, '>');

      patches.push({ start: this.xml.indexOf(this.sheetDataOpenTag), end: this.sheetDataCloseStart, replacement: `${ opening }${ rows }</${ this.sheetDataClosingName }>` });
    } else {
      for (const [position, rows] of rowInsertions) patches.push({
        start: position,
        end: position,
        replacement: rows.sort((left, right) => left.rowIndex - right.rowIndex).map(row => row.xml).join(''),
      });
    }
    // Only cell edits can move the used range; merge, freeze and width-only saves keep <dimension> byte-identical.
    const max = overrides.size ? this.maximumAddress(finalCells) : null;

    if (this.dimensionTag && max) {
      const updated = this.setAttribute(this.dimensionTag, 'ref', `${ this.columnName(0) }1:${ this.columnName(max.col) }${ max.row + 1 }`);

      if (updated !== this.dimensionTag) {
        const start = this.xml.indexOf(this.dimensionTag);

        if (start >= 0) patches.push({ start, end: start + this.dimensionTag.length, replacement: updated });
      }
    }
    let result = this.applyPatches(this.xml, patches);

    if (mergeRangesChanged) result = this.writeMergedRanges(result, mergeRanges ?? []);
    if (freezeChanged) result = this.writeFreeze(result, freeze);
    if (columnWidthOverrides.size || hiddenColumnOverrides.size) result = this.writeColumnProperties(result, columnWidthOverrides, hiddenColumnOverrides);

    return this.textCodec.encode(result, this.originalBytes);
  }

  structuralEditBlockReason(edit:OoxmlStructuralEdit):string | null {
    if (this.editSafetyReason) return this.editSafetyReason;
    const blockedElements = new Set([
      'mergeCells', 'autoFilter', 'conditionalFormatting', 'dataValidations', 'dataValidation', 'hyperlinks',
      'tableParts', 'drawing', 'legacyDrawing', 'legacyDrawingHF', 'extLst', 'customSheetViews', 'pivotTableParts',
    ]);
    const tokenizer = new StreamingXmlTokenizer(this.xml);
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && blockedElements.has(token.localName)) {
        return `This worksheet contains ${ token.localName } ranges that cannot be shifted safely; the structural edit was refused.`;
      }
      if (token.kind === 'start' && token.localName === 'row') {
        const index = Number(token.attributes.r);

        if (!Number.isInteger(index) || index < 1) return 'Worksheet rows without explicit indexes cannot be shifted safely; the structural edit was refused.';
      }
    }
    if (edit.op.endsWith('cols')) {
      const sorted = [...this.columnNodes].sort((left, right) => left.min - right.min);

      for (let index = 1; index < sorted.length; index++) {
        if (sorted[index].min <= sorted[index - 1].max) return 'Overlapping OOXML column definitions cannot be shifted safely; the structural edit was refused.';
      }
      if (edit.op === 'insert-cols' && sorted.some(node => node.max >= edit.index + 1 && node.max + edit.count > 16_384)) {
        return 'The inserted columns would move existing column definitions outside Excel worksheet limits.';
      }
    }

    return null;
  }

  rewriteForStructuralEdit(
    edit:OoxmlStructuralEdit,
    targetSheetName:string,
    formulaSheetName:string,
    shiftCells:boolean,
  ):StructuralRewriteResult {
    const patches:Array<{ start:number; end:number; replacement:string }> = [];
    const removedCells = new Set<string>();

    if (shiftCells) {
      const blocked = this.structuralEditBlockReason(edit);

      if (blocked) return { bytes:new Uint8Array(this.originalBytes), changed:false, blocked };

      for (const row of this.rows.values()) {
        const mapped = edit.op.endsWith('rows')
          ? this.mapStructuralAddress({ row:row.index - 1, col:0 }, edit)
          : { row:row.index - 1, col:0 };

        if (!mapped) {
          patches.push({ start:row.start, end:row.end, replacement:'' });
          for (const cell of this.cells.values()) if (cell.address.row === row.index - 1) removedCells.add(this.cellKey(cell.address));
          continue;
        }
        let openingTag = this.setAttribute(row.openingTag, 'r', String(mapped.row + 1));

        if (edit.op.endsWith('cols')) openingTag = this.removeAttribute(openingTag, 'spans');
        if (openingTag !== row.openingTag) patches.push({ start:row.start, end:row.start + row.openingTag.length, replacement:openingTag });
      }

      for (const node of this.cells.values()) {
        if (removedCells.has(this.cellKey(node.address))) continue;
        const mapped = this.mapStructuralAddress(node.address, edit);

        if (!mapped) {
          removedCells.add(this.cellKey(node.address));
          patches.push({ start:node.start, end:node.end, replacement:'' });
          continue;
        }
        const openingTag = this.setAttribute(node.openingTag, 'r', this.ref(mapped));

        if (openingTag !== node.openingTag) patches.push({ start:node.start, end:node.start + node.openingTag.length, replacement:openingTag });
      }

      patches.push(...this.columnDefinitionPatches(edit));
      patches.push(...this.dimensionPatches(edit));
      patches.push(...this.viewPatches(edit));
    }

    for (const node of this.cells.values()) {
      if (removedCells.has(this.cellKey(node.address)) || node.cell.formula === undefined) continue;
      if (shiftCells && (node.cell.formulaSharedIndex !== undefined || node.cell.formulaRepresentation !== undefined)) {
        return { bytes:new Uint8Array(this.originalBytes), changed:false, blocked:'This worksheet has a shared or array formula that cannot be shifted safely.' };
      }
      const mapped = this.formulaReferences.rewrite(node.cell.formula, formulaSheetName, targetSheetName, edit);

      if (mapped.blocked) return { bytes:new Uint8Array(this.originalBytes), changed:false, blocked:mapped.blocked };
      if (mapped.formula === node.cell.formula) continue;
      if (node.cell.formulaSharedIndex !== undefined || node.cell.formulaRepresentation !== undefined) {
        return { bytes:new Uint8Array(this.originalBytes), changed:false, blocked:'A shared or array formula reference cannot be shifted safely.' };
      }
      const formulaPatch = this.formulaPatch(node, mapped.formula);

      if (!formulaPatch) return { bytes:new Uint8Array(this.originalBytes), changed:false, blocked:'A formula token could not be rewritten safely.' };
      patches.push(formulaPatch);
    }
    if (!patches.length) return { bytes:new Uint8Array(this.originalBytes), changed:false };
    const xml = this.applyPatches(this.xml, patches);

    return { bytes:this.textCodec.encode(xml, this.originalBytes), changed:true };
  }

  canSetColumnWidth(col: number): boolean {
    return this.columnNodes.filter(node => node.min <= col + 1 && node.max >= col + 1).length <= 1;
  }

  private mapStructuralAddress(address:CellAddress, edit:OoxmlStructuralEdit):CellAddress | null {
    const rowOperation = edit.op.endsWith('rows');
    const index = rowOperation ? address.row : address.col;
    const lastDeleted = edit.index + edit.count - 1;
    let nextIndex = index;

    if (edit.op.startsWith('insert-')) {
      if (index >= edit.index) nextIndex += edit.count;
    } else if (index >= edit.index && index <= lastDeleted) return null;
    else if (index > lastDeleted) nextIndex -= edit.count;

    if (rowOperation && (nextIndex < 0 || nextIndex >= 1_048_576)) throw new Error('The row edit would move cells outside Excel worksheet limits.');
    if (!rowOperation && (nextIndex < 0 || nextIndex >= 16_384)) throw new Error('The column edit would move cells outside Excel worksheet limits.');

    return rowOperation ? { ...address, row:nextIndex } : { ...address, col:nextIndex };
  }

  private columnDefinitionPatches(edit:OoxmlStructuralEdit):Array<{ start:number; end:number; replacement:string }> {
    if (!edit.op.endsWith('cols') || !this.columnNodes.length) return [];
    const start = edit.index + 1;
    const lastDeleted = start + edit.count - 1;
    const patches:Array<{ start:number; end:number; replacement:string }> = [];

    for (const node of this.columnNodes) {
      let ranges:Array<{ min:number; max:number }>;

      if (edit.op === 'insert-cols') {
        if (node.max < start) ranges = [{ min:node.min, max:node.max }];
        else if (node.min >= start) ranges = [{ min:node.min + edit.count, max:node.max + edit.count }];
        else ranges = [
          ...(node.min < start ? [{ min:node.min, max:start - 1 }] : []),
          ...(node.max >= start ? [{ min:start + edit.count, max:node.max + edit.count }] : []),
        ];
      } else if (node.max < start) ranges = [{ min:node.min, max:node.max }];
      else if (node.min > lastDeleted) ranges = [{ min:node.min - edit.count, max:node.max - edit.count }];
      else ranges = [
        ...(node.min < start ? [{ min:node.min, max:start - 1 }] : []),
        ...(node.max > lastDeleted ? [{ min:lastDeleted + 1 - edit.count, max:node.max - edit.count }] : []),
      ];
      const replacement = ranges.map(range => this.setAttribute(this.setAttribute(node.raw, 'min', String(range.min)), 'max', String(range.max))).join('');

      patches.push({ start:node.start, end:node.end, replacement });
    }

    return patches;
  }

  private dimensionPatches(edit:OoxmlStructuralEdit):Array<{ start:number; end:number; replacement:string }> {
    if (!this.dimensionTag) return [];
    const attributes = this.attributes(this.dimensionTag);
    const match = /^([^:]+)(?::([^:]+))?$/.exec(attributes.ref ?? '');
    const start = match ? this.address(match[1]) : null;
    const end = match ? this.address(match[2] ?? match[1]) : null;

    if (!start || !end) throw new Error('Worksheet dimension is not a cell range that can be shifted safely.');
    const mappedStart = this.mapStructuralAddress(start, edit) ?? this.clampDeletedAddress(start, edit);
    const mappedEnd = this.mapStructuralAddress(end, edit) ?? this.clampDeletedAddress(end, edit);
    const min = { row:Math.min(mappedStart.row, mappedEnd.row), col:Math.min(mappedStart.col, mappedEnd.col) };
    const max = { row:Math.max(mappedStart.row, mappedEnd.row), col:Math.max(mappedStart.col, mappedEnd.col) };
    const ref = min.row === max.row && min.col === max.col
      ? this.ref(min)
      : `${ this.ref(min) }:${ this.ref(max) }`;
    const updated = this.setAttribute(this.dimensionTag, 'ref', ref);

    if (updated === this.dimensionTag) return [];
    const offset = this.xml.indexOf(this.dimensionTag);

    return offset < 0 ? [] : [{ start:offset, end:offset + this.dimensionTag.length, replacement:updated }];
  }

  private viewPatches(edit:OoxmlStructuralEdit):Array<{ start:number; end:number; replacement:string }> {
    const patches:Array<{ start:number; end:number; replacement:string }> = [];
    const tokenizer = new StreamingXmlTokenizer(this.xml);
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind !== 'start' || (token.localName !== 'pane' && token.localName !== 'selection')) continue;
      let opening = token.raw;

      if (token.localName === 'pane') {
        for (const [attribute, rows] of [['ySplit', true], ['xSplit', false]] as const) {
          const value = token.attributes[attribute];

          if (value === undefined || rows !== edit.op.endsWith('rows')) continue;
          const split = Number(value);

          if (!Number.isInteger(split) || split < 0) continue;
          opening = this.setAttribute(opening, attribute, String(this.mapSplit(split, edit)));
        }
        const topLeft = token.attributes.topLeftCell;

        if (topLeft) opening = this.setAttribute(opening, 'topLeftCell', this.mapMetadataCell(topLeft, edit));
      } else {
        const activeCell = token.attributes.activeCell;
        const sqref = token.attributes.sqref;

        if (activeCell) opening = this.setAttribute(opening, 'activeCell', this.mapMetadataCell(activeCell, edit));
        if (sqref) opening = this.setAttribute(opening, 'sqref', this.mapMetadataRanges(sqref, edit));
      }
      if (opening !== token.raw) patches.push({ start:token.start, end:token.end, replacement:opening });
    }

    return patches;
  }

  private mapMetadataRanges(value:string, edit:OoxmlStructuralEdit):string {
    return value.split(/\s+/).filter(Boolean).map(range => {
      const parts = range.split(':');
      const start = this.mapMetadataCell(parts[0], edit);
      const end = parts[1] ? this.mapMetadataCell(parts[1], edit) : '';

      return end ? `${ start }:${ end }` : start;
    }).join(' ');
  }

  private mapMetadataCell(value:string, edit:OoxmlStructuralEdit):string {
    const address = this.address(value);

    if (!address) return value;
    const mapped = this.mapStructuralAddress(address, edit) ?? this.clampDeletedAddress(address, edit);

    return this.ref(mapped);
  }

  private clampDeletedAddress(address:CellAddress, edit:OoxmlStructuralEdit):CellAddress {
    const rowOperation = edit.op.endsWith('rows');

    return rowOperation ? { ...address, row:edit.index } : { ...address, col:edit.index };
  }

  private mapSplit(split:number, edit:OoxmlStructuralEdit):number {
    const start = edit.index;

    if (edit.op.startsWith('insert-')) return start < split ? split + edit.count : split;
    const removedFromFrozen = Math.min(edit.count, Math.max(0, split - start));

    return Math.max(0, split - removedFromFrozen);
  }

  private formulaPatch(node:OoxmlCellNode, formula:string):{ start:number; end:number; replacement:string } | null {
    const tokenizer = new StreamingXmlTokenizer(node.raw);
    let formulaStart:number | null = null;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'f') {
        if (token.selfClosing) return null;
        formulaStart = token.end;
      } else if (token.kind === 'end' && token.localName === 'f' && formulaStart !== null) {
        return {
          start:node.start + formulaStart,
          end:node.start + token.start,
          replacement:StreamingXmlTokenizer.escapeFormulaText(this.formulas.toStored(formula)),
        };
      }
    }

    return null;
  }

  columnWidth(col: number): number | undefined {
    return this.columnWidths.get(col);
  }

  private parse(): void {
    const tokenizer = new StreamingXmlTokenizer(this.xml);
    let currentRow: OoxmlRowNode | null = null;
    let currentColumn: { token: XmlToken; min: number; max: number; width?: number; hidden?: boolean } | null = null;
    let inCols = false;
    let currentCell: MutableCell | null = null;
    let previousRowIndex: number | null = 0;
    let nextCellColumn = 0;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'mergeCell') this.readMergeRange(token.attributes.ref);
      if (token.kind === 'start' && token.localName === 'dimension') this.dimensionTag = token.raw;
      if (token.kind === 'start' && token.localName === 'sheetFormatPr') {
        const defaultWidth = Number(token.attributes.defaultColWidth);

        if (Number.isFinite(defaultWidth) && defaultWidth > 0) this.defaultColumnWidth = this.toPixels(defaultWidth);
      }
      if (token.kind === 'start' && token.localName === 'cols') inCols = !token.selfClosing;
      if (inCols && token.kind === 'start' && token.localName === 'col') {
        const min = Number(token.attributes.min);
        const max = Number(token.attributes.max);
        const width = Number(token.attributes.width);

        if (Number.isInteger(min) && Number.isInteger(max) && min > 0 && max >= min) {
          currentColumn = { token, min, max, ...(Number.isFinite(width) && width > 0 ? { width } : {}), ...(token.attributes.hidden === '1' || token.attributes.hidden === 'true' ? { hidden: true } : {}) };
          if (token.selfClosing) {
            this.addColumn(currentColumn, token.end);
            currentColumn = null;
          }
        }
      } else if (inCols && token.kind === 'end' && token.localName === 'col' && currentColumn) {
        this.addColumn(currentColumn, token.end);
        currentColumn = null;
      }
      if (token.kind === 'end' && token.localName === 'cols') inCols = false;
      if (token.kind === 'start' && token.localName === 'sheetData') {
        this.sheetDataOpenEnd = token.end;
        this.sheetDataOpenTag = token.raw;
        this.sheetDataClosingName = token.name;
        this.sheetDataSelfClosing = token.selfClosing;
        if (token.selfClosing) this.sheetDataCloseStart = token.end;
      }
      if (token.kind === 'end' && token.localName === 'sheetData') this.sheetDataCloseStart = token.start;
      if (token.kind === 'start' && token.localName === 'row') {
        const explicitIndex = token.attributes.r;
        const index: number = explicitIndex === undefined
          ? (previousRowIndex === null ? Number.NaN : previousRowIndex + 1)
          : Number(explicitIndex);

        if (!Number.isSafeInteger(index) || index < 1) {
          this.markEditUnsafe('This worksheet contains a row whose position cannot be inferred safely; edits are disabled to protect existing cell order.');
          currentRow = null;
          previousRowIndex = null;
        } else {
          if (previousRowIndex !== null && index <= previousRowIndex) {
            this.markEditUnsafe('This worksheet has duplicate or out-of-order row positions; edits are disabled to protect existing cell order.');
          }
          currentRow = { index, start: token.start, closeStart: token.end, end: token.end, openingTag: token.raw, closingName: token.name, selfClosing: token.selfClosing };
          this.rowCount = Math.max(this.rowCount, index);
          previousRowIndex = index;
          nextCellColumn = 0;
          if (token.selfClosing) {
            this.rows.set(index, { ...currentRow });
            currentRow = null;
          }
        }
      } else if (token.kind === 'end' && token.localName === 'row' && currentRow) {
        currentRow.closeStart = token.start;
        currentRow.end = token.end;
        this.rows.set(currentRow.index, currentRow);
        currentRow = null;
      }
      if (token.kind === 'start' && token.localName === 'c' && !currentCell) {
        const explicitRef = token.attributes.r;
        const address: CellAddress | null = explicitRef === undefined
          ? currentRow ? { row: currentRow.index - 1, col: nextCellColumn } : null
          : this.address(explicitRef);

        if (!address) {
          this.markEditUnsafe('This worksheet contains a cell whose position cannot be inferred safely; edits are disabled to protect existing cell order.');
        } else {
          if (!currentRow) this.markEditUnsafe('This worksheet contains a cell outside a row; edits are disabled to protect existing cell order.');
          else if (address.row !== currentRow.index - 1) {
            this.markEditUnsafe('This worksheet contains a cell reference that disagrees with its row; edits are disabled to protect existing cell order.');
          }
          if (address.col < nextCellColumn) {
            this.markEditUnsafe('This worksheet has duplicate or out-of-order cell positions; edits are disabled to protect existing cell order.');
          }
          nextCellColumn = Math.max(nextCellColumn, address.col + 1);
        }
        currentCell = { token, address, formula: '', hasFormula: false, value: '', hasValue: false, inlineText: '', target: null };
        if (token.selfClosing) {
          this.finishCell(currentCell, token.end, token.name);
          currentCell = null;
        }
        continue;
      }
      if (!currentCell) continue;
      if (token.kind === 'start' && token.localName === 'f') {
        currentCell.hasFormula = true;
        currentCell.formulaType = token.attributes.t;
        currentCell.formulaSharedIndex = token.attributes.t === 'shared' ? token.attributes.si : undefined;
        currentCell.target = 'formula';
      } else if (token.kind === 'start' && token.localName === 'v') {
        currentCell.hasValue = true;
        currentCell.target = 'value';
      }
      else if (token.kind === 'start' && token.localName === 't') currentCell.target = 'inline';
      else if (token.kind === 'text') {
        const text = StreamingXmlTokenizer.decodeEntities(token.raw);

        if (currentCell.target === 'formula') currentCell.formula += text;
        else if (currentCell.target === 'value') currentCell.value += text;
        else if (currentCell.target === 'inline') currentCell.inlineText += text;
      } else if (token.kind === 'end' && ['f', 'v', 't'].includes(token.localName)) currentCell.target = null;
      else if (token.kind === 'end' && token.localName === 'c') {
        this.finishCell(currentCell, token.end, token.name);
        currentCell = null;
      }
    }
    if (this.sheetDataOpenEnd < 0 || this.sheetDataCloseStart < 0) throw new Error('Worksheet is missing sheetData');
  }

  private finishCell(source: MutableCell, end: number, closingName: string): void {
    const address = source.address;
    const ref = source.token.attributes.r ?? (address ? this.ref(address) : '');

    if (!address || !ref) return;
    const type = source.token.attributes.t ?? '';
    let value: CellValue = { kind: 'empty' };
    const scalar = type === 'inlineStr' ? source.inlineText : source.value;

    if (type === 'inlineStr') value = { kind: 'text', text: StreamingXmlTokenizer.decodeExcelText(source.inlineText) };
    else if (type === 's') value = { kind: 'text', text: this.sharedStrings[Number(source.value)] ?? '' };
    else if (type === 'str') value = source.value ? { kind: 'text', text: StreamingXmlTokenizer.decodeExcelText(source.value) } : { kind: 'empty' };
    else if (type === 'b') value = { kind: 'boolean', value: source.value === '1' };
    else if (type === 'e') value = { kind: 'error', code: StreamingXmlTokenizer.decodeExcelText(source.value) };
    else if (scalar !== '') {
      const parsed = Number(scalar);

      value = Number.isFinite(parsed) ? { kind: 'number', value: parsed, raw: scalar } : { kind: 'text', text: StreamingXmlTokenizer.decodeExcelText(scalar) };
    }
    const cell: SpreadsheetCell = {
      value,
      ...(source.hasFormula ? { formula: this.formulas.toDisplay(source.formula) } : {}),
      ...(source.formulaSharedIndex !== undefined ? { formulaSharedIndex: source.formulaSharedIndex } : {}),
      ...(source.hasFormula && source.formulaType && source.formulaType !== 'normal' ? {
        unevaluated: true,
        formulaRepresentation: source.formulaType === 'shared' ? 'shared' : source.formulaType === 'array' ? 'array' : 'data-table',
      } : source.hasFormula && (!source.hasValue || (value.kind === 'error' && value.code === '#NAME?')) ? { unevaluated: true } : {}),
      ...(source.token.attributes.s !== undefined ? { styleRef: Number(source.token.attributes.s) } : {}),
    };
    const node: OoxmlCellNode = {
      ref, address, cell, raw: this.xml.slice(source.token.start, end), openingTag: source.token.raw,
      closingName, start: source.token.start, end, selfClosing: source.token.selfClosing,
    };

    this.cells.set(ref, node);
    this.rowCount = Math.max(this.rowCount, address.row + 1);
    this.colCount = Math.max(this.colCount, address.col + 1);
  }

  private serializeCell(cell: SpreadsheetCell, address: CellAddress, node: OoxmlCellNode | null): string {
    const ref = this.ref(address);

    if (node && JSON.stringify(cell.value) === JSON.stringify(node.cell.value) && cell.formula === node.cell.formula
      && cell.formulaSharedIndex === node.cell.formulaSharedIndex) {
      let opening = node.openingTag;

      opening = cell.styleRef === undefined ? this.removeAttribute(opening, 's') : this.setAttribute(opening, 's', String(cell.styleRef));
      const raw = cell.value.kind === 'empty'
        ? this.applyPatches(node.raw, this.childElementsOf(node.raw, 'c', 'v').map(value => ({ start: value.start, end: value.end, replacement: '' })))
        : node.raw;
      const content = raw.slice(node.openingTag.length);

      if (cell.value.kind === 'empty' && cell.formula === undefined && content.trim() === `</${ node.closingName }>`)
        return opening.replace(/\s*\/?>$/, '/>');

      return `${ opening }${ content }`;
    }
    const openingName = node ? /^<([^\s/>]+)/.exec(node.openingTag)?.[1] ?? this.elementName('c') : this.elementName('c');
    let opening = node?.openingTag ?? `<${ openingName } r="${ ref }"/>`;

    opening = this.setAttribute(opening, 'r', ref);
    opening = cell.styleRef === undefined ? this.removeAttribute(opening, 's') : this.setAttribute(opening, 's', String(cell.styleRef));
    let type = '';
    let contents = '';

    if (cell.formula !== undefined) {
      if (cell.value.kind === 'text') type = 'str';
      if (cell.value.kind === 'boolean') type = 'b';
      if (cell.value.kind === 'error') type = 'e';
      const formulaName = this.elementName('f');

      contents = `<${ formulaName }>${ StreamingXmlTokenizer.escapeFormulaText(this.formulas.toStored(cell.formula)) }</${ formulaName }>${ this.valueXml(cell.value) }`;
    } else if (cell.value.kind === 'text') {
      type = 'inlineStr';
      const inlineName = this.elementName('is');
      const textName = this.elementName('t');

      contents = `<${ inlineName }><${ textName } xml:space="preserve">${ StreamingXmlTokenizer.escapeExcelText(cell.value.text) }</${ textName }></${ inlineName }>`;
    } else {
      if (cell.value.kind === 'boolean') type = 'b';
      if (cell.value.kind === 'error') type = 'e';
      contents = this.valueXml(cell.value);
    }
    opening = type ? this.setAttribute(opening, 't', type) : this.removeAttribute(opening, 't');
    opening = opening.replace(/\s*\/\s*>$/, '>');
    const closing = `</${ node?.closingName ?? openingName }>`;

    if (!contents) return opening.replace(/>$/, '/>');
    return `${ opening }${ contents }${ closing }`;
  }

  private valueXml(value: CellValue): string {
    switch (value.kind) {
    case 'empty': return '';
    case 'text': return `<${ this.elementName('v') }>${ StreamingXmlTokenizer.escapeExcelText(value.text) }</${ this.elementName('v') }>`;
    case 'number': return `<${ this.elementName('v') }>${ StreamingXmlTokenizer.escapeText(value.raw ?? String(value.value)) }</${ this.elementName('v') }>`;
    case 'date': return `<${ this.elementName('v') }>${ StreamingXmlTokenizer.escapeText(value.raw ?? String(value.serial)) }</${ this.elementName('v') }>`;
    case 'boolean': return `<${ this.elementName('v') }>${ value.value ? '1' : '0' }</${ this.elementName('v') }>`;
    case 'error': return `<${ this.elementName('v') }>${ StreamingXmlTokenizer.escapeExcelText(value.code) }</${ this.elementName('v') }>`;
    }
  }

  private applyPatches(xml: string, patches: Array<{ start: number; end: number; replacement: string }>): string {
    let output = xml;

    for (const patch of patches.sort((left, right) => right.start - left.start || right.end - left.end)) {
      output = `${ output.slice(0, patch.start) }${ patch.replacement }${ output.slice(patch.end) }`;
    }

    return output;
  }

  private markEditUnsafe(reason: string): void {
    this.editSafetyReason ??= reason;
  }

  private maximumAddress(cells: ReadonlyMap<string, OoxmlCellNode>): CellAddress | null {
    let maximum: CellAddress | null = null;

    for (const node of cells.values()) {
      if (!maximum) maximum = node.address;
      else maximum = { row: Math.max(maximum.row, node.address.row), col: Math.max(maximum.col, node.address.col) };
    }

    return maximum;
  }

  private addressFromKey(key: string): CellAddress {
    const [row, col] = key.split(':').map(Number);

    return { row, col };
  }

  private address(ref: string): CellAddress | null {
    const match = /^\$?([A-Z]+)\$?(\d+)$/i.exec(ref);

    if (!match) return null;
    const col = [...match[1].toUpperCase()].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;
    const row = Number(match[2]) - 1;

    return row >= 0 && col >= 0 ? { row, col } : null;
  }

  private columnName(index: number): string {
    let value = index + 1;
    let name = '';

    while (value > 0) {
      const digit = (value - 1) % 26;

      name = String.fromCharCode(65 + digit) + name;
      value = Math.floor((value - 1) / 26);
    }

    return name;
  }

  private addColumn(column: { token: XmlToken; min: number; max: number; width?: number; hidden?: boolean }, end: number): void {
    const node: OoxmlColumnNode = {
      min: column.min, max: column.max, start: column.token.start, end,
      raw: this.xml.slice(column.token.start, end), selfClosing: column.token.selfClosing,
      ...(column.width ? { width: column.width } : {}),
      ...(column.hidden ? { hidden: true } : {}),
    };

    this.columnNodes.push(node);
    if (node.width) {
      for (let index = node.min - 1; index < node.max; index++) this.columnWidths.set(index, this.toPixels(node.width));
    }
    if (node.hidden) for (let index = node.min - 1; index < node.max; index++) this.columnHidden.set(index, true);
  }

  private readFreeze(): { rows: number; cols: number } {
    const sheetViews = this.childElementsOf(this.xml, 'worksheet', 'sheetViews')[0];
    const sheetView = sheetViews ? this.childElementsOf(this.xml, 'sheetViews', 'sheetView')[0] : undefined;
    const pane = sheetView ? this.childElementsOf(this.xml, 'sheetView', 'pane')[0] : undefined;
    const attrs = pane ? this.attributes(pane.openTag) : {};

    if (!pane || attrs.state !== 'frozen') return { rows: 0, cols: 0 };

    return {
      rows: this.validSplit(attrs.ySplit),
      cols: this.validSplit(attrs.xSplit),
    };
  }

  private readMergeRange(ref:string | undefined):void {
    const parts = ref?.split(':') ?? [];
    const start = parts.length === 2 ? this.address(parts[0] ?? '') : null;
    const end = parts.length === 2 ? this.address(parts[1] ?? '') : null;

    if (!start || !end || !this.validMergeRange({ start, end })
      || this.mergeRanges.some(range => this.rangesIntersect(range, { start, end }))) {
      this.hasUnsupportedMergeData = true;
      return;
    }
    this.mergeRanges.push({ start, end });
  }

  private writeMergedRanges(xml:string, ranges:readonly CellRange[]):string {
    const existing = this.childElementsOf(xml, 'worksheet', 'mergeCells')[0];

    if (!ranges.length) return existing ? this.replaceSpan(xml, existing.start, existing.end, '') : xml;
    const mergeCellName = this.elementName('mergeCell');
    const mergeCellsName = this.elementName('mergeCells');
    const cells = ranges.map(range => `<${ mergeCellName } ref="${ this.ref(range.start) }:${ this.ref(range.end) }"/>`).join('');

    if (existing) {
      const opening = this.setAttribute(existing.openTag, 'count', String(ranges.length)).replace(/\s*\/\s*>$/, '>');
      const replacement = `${ opening }${ cells }</${ mergeCellsName }>`;

      return this.replaceSpan(xml, existing.start, existing.end, replacement);
    }
    if (!this.childElementsOf(xml, 'worksheet', 'sheetData')[0]) throw new Error('Worksheet is missing its sheetData element');
    const added = `<${ mergeCellsName } count="${ ranges.length }">${ cells }</${ mergeCellsName }>`;
    const insertAt = this.mergeCellsInsertOffset(xml);

    return `${ xml.slice(0, insertAt) }${ added }${ xml.slice(insertAt) }`;
  }

  /** CT_Worksheet sequence: mergeCells follows these siblings and must precede everything after them. */
  private static readonly ELEMENTS_BEFORE_MERGE_CELLS = [
    'sheetData', 'sheetCalcPr', 'sheetProtection', 'protectedRanges', 'scenarios',
    'autoFilter', 'sortState', 'dataConsolidate', 'customSheetViews',
  ];

  private mergeCellsInsertOffset(xml:string):number {
    let offset = 0;

    for (const name of OoxmlWorksheetPart.ELEMENTS_BEFORE_MERGE_CELLS) {
      for (const element of this.childElementsOf(xml, 'worksheet', name)) offset = Math.max(offset, element.end);
    }
    return offset;
  }

  private validMergeRange(range:CellRange):boolean {
    return range.start.row >= 0 && range.end.row < 1_048_576
      && range.start.col >= 0 && range.end.col < 16_384
      && range.start.row <= range.end.row && range.start.col <= range.end.col
      && (range.start.row < range.end.row || range.start.col < range.end.col);
  }

  private rangesIntersect(left:CellRange, right:CellRange):boolean {
    return left.start.row <= right.end.row && left.end.row >= right.start.row
      && left.start.col <= right.end.col && left.end.col >= right.start.col;
  }

  private sameMergeRanges(left:readonly CellRange[], right:readonly CellRange[]):boolean {
    return left.length === right.length && left.every(range => right.some(candidate =>
      range.start.row === candidate.start.row && range.start.col === candidate.start.col
      && range.end.row === candidate.end.row && range.end.col === candidate.end.col));
  }

  private writeFreeze(xml: string, freeze: { rows: number; cols: number }): string {
    const shouldFreeze = freeze.rows > 0 || freeze.cols > 0;
    const views = this.childElementsOf(xml, 'worksheet', 'sheetViews')[0];

    if (!views && !shouldFreeze) return xml;
    const pane = shouldFreeze ? this.freezePane(freeze) : '';
    const paneName = freeze.rows && freeze.cols ? 'bottomRight' : freeze.rows ? 'bottomLeft' : 'topRight';

    if (!views) {
      const sheetData = this.childElementsOf(xml, 'worksheet', 'sheetData')[0];
      const sheetFormat = this.childElementsOf(xml, 'worksheet', 'sheetFormatPr')[0];
      const cols = this.childElementsOf(xml, 'worksheet', 'cols')[0];
      const insertAt = sheetFormat?.start ?? cols?.start ?? sheetData?.start ?? this.rootElement(xml)?.closeStart;

      if (insertAt === undefined) throw new Error('Worksheet is missing its root element');
      const sheetViewsName = this.elementName('sheetViews');
      const sheetViewName = this.elementName('sheetView');
      const selectionName = this.elementName('selection');
      const view = `<${ sheetViewsName }><${ sheetViewName } workbookViewId="0">${ pane }<${ selectionName } pane="${ paneName }"/></${ sheetViewName }></${ sheetViewsName }>`;

      return `${ xml.slice(0, insertAt) }${ view }${ xml.slice(insertAt) }`;
    }
    const sheetViewsChildren = this.childElementsOf(xml, 'sheetViews', 'sheetView');
    let sheetView = sheetViewsChildren[0];

    if (!sheetView) {
      const sheetViewName = this.elementName('sheetView');
      const selectionName = this.elementName('selection');
      const view = shouldFreeze ? `<${ sheetViewName } workbookViewId="0">${ pane }<${ selectionName } pane="${ paneName }"/></${ sheetViewName }>` : '';

      return shouldFreeze ? this.replaceElementContent(xml, views, view) : xml;
    }
    if (sheetView.selfClosing) {
      const selection = shouldFreeze ? `<${ this.elementName('selection') } pane="${ paneName }"/>` : '';
      const view = this.expandElement(sheetView, `${ pane }${ selection }`);

      return this.replaceSpan(xml, sheetView.start, sheetView.end, view);
    }
    let viewXml = xml.slice(sheetView.start, sheetView.end);
    const relativeView = this.shiftElement(sheetView, -sheetView.start);
    const panes = this.childElementsOf(viewXml, 'sheetView', 'pane');
    const selections = this.childElementsOf(viewXml, 'sheetView', 'selection');
    const patches: Array<{ start: number; end: number; replacement: string }> = [];

    if (panes.length) {
      patches.push({ start: panes[0].start, end: panes[0].end, replacement: pane });
      for (const extra of panes.slice(1)) patches.push({ start: extra.start, end: extra.end, replacement: '' });
    } else if (shouldFreeze) patches.push({ start: relativeView.openEnd, end: relativeView.openEnd, replacement: pane });
    if (shouldFreeze) {
      if (selections.length) {
        const first = selections[0];
        patches.push({ start: first.start, end: first.end, replacement: this.setAttribute(first.openTag, 'pane', paneName) });
        for (const extra of selections.slice(1)) patches.push({ start: extra.start, end: extra.end, replacement: '' });
      } else patches.push({ start: relativeView.closeStart, end: relativeView.closeStart, replacement: `<${ this.elementName('selection') } pane="${ paneName }"/>` });
    } else {
      for (const selection of selections) patches.push({ start: selection.start, end: selection.end, replacement: this.removeAttribute(selection.openTag, 'pane') });
    }
    viewXml = this.applyPatches(viewXml, patches);

    return this.replaceSpan(xml, sheetView.start, sheetView.end, viewXml);
  }

  private writeColumnProperties(
    xml: string,
    widthOverrides: ReadonlyMap<number, number>,
    hiddenOverrides: ReadonlyMap<number, boolean>,
  ): string {
    const targetColumns = [...new Set([...widthOverrides.keys(), ...hiddenOverrides.keys()])].sort((left, right) => left - right);

    for (const col of targetColumns) if (!this.canSetColumnWidth(col)) throw new Error(`Column ${ col + 1 } has overlapping OOXML column definitions`);
    const consumed = new Set<number>();
    const records: Array<{ min: number; xml: string }> = [];

    for (const node of this.columnNodes) {
      const edits = targetColumns.filter(col => col + 1 >= node.min && col + 1 <= node.max);
      let cursor = node.min;

      for (const col of edits) {
        const oneBased = col + 1;

        if (cursor < oneBased) records.push({ min: cursor, xml: this.columnRange(node.raw, cursor, oneBased - 1) });
        let updated = this.setAttribute(this.setAttribute(node.raw, 'min', String(oneBased)), 'max', String(oneBased));
        const width = widthOverrides.get(col);

        if (width !== undefined) updated = this.setAttribute(this.setAttribute(updated, 'width', this.toExcelWidth(width)), 'customWidth', '1');
        const hidden = hiddenOverrides.get(col);

        if (hidden !== undefined) updated = hidden ? this.setAttribute(updated, 'hidden', '1') : this.removeAttribute(updated, 'hidden');
        records.push({ min: oneBased, xml: updated });
        consumed.add(col);
        cursor = oneBased + 1;
      }
      if (cursor <= node.max) records.push({ min: cursor, xml: this.columnRange(node.raw, cursor, node.max) });
    }
    for (const col of targetColumns) {
      if (consumed.has(col)) continue;
      const oneBased = col + 1;
      const width = widthOverrides.get(col);
      const hidden = hiddenOverrides.get(col);
      const attrs = `${ width !== undefined ? ` width="${ this.toExcelWidth(width) }" customWidth="1"` : '' }${ hidden ? ' hidden="1"' : '' }`;

      if (attrs) records.push({ min: oneBased, xml: `<${ this.elementName('col') } min="${ oneBased }" max="${ oneBased }"${ attrs }/>` });
    }
    records.sort((left, right) => left.min - right.min);
    const columns = records.map(record => record.xml).join('');
    const container = this.childElementsOf(xml, 'worksheet', 'cols')[0];

    if (container && !container.selfClosing) {
      const openEnd = container.openEnd;
      const closeStart = container.closeStart;

      return this.replaceSpan(xml, openEnd, closeStart, columns);
    }
    if (container?.selfClosing) {
      const colsName = this.elementName('cols');

      return this.replaceSpan(xml, container.start, container.end, `<${ colsName }>${ columns }</${ colsName }>`);
    }
    const sheetData = this.childElementsOf(xml, 'worksheet', 'sheetData')[0];

    if (!sheetData) throw new Error('Worksheet is missing its sheetData element');
    const colsName = this.elementName('cols');

    return `${ xml.slice(0, sheetData.start) }<${ colsName }>${ columns }</${ colsName }>${ xml.slice(sheetData.start) }`;
  }

  private columnRange(source: string, min: number, max: number): string {
    return this.setAttribute(this.setAttribute(source, 'min', String(min)), 'max', String(max));
  }

  private freezePane(freeze: { rows: number; cols: number }): string {
    const attrs = [
      ...(freeze.cols ? [`xSplit="${ freeze.cols }"`] : []),
      ...(freeze.rows ? [`ySplit="${ freeze.rows }"`] : []),
      `topLeftCell="${ this.cellRef(freeze.rows, freeze.cols) }"`,
      `activePane="${ freeze.rows && freeze.cols ? 'bottomRight' : freeze.rows ? 'bottomLeft' : 'topRight' }"`,
      'state="frozen"',
    ];

    return `<${ this.elementName('pane') } ${ attrs.join(' ') }/>`;
  }

  private childElementsOf(xml: string, parentName: string, childName: string): OoxmlElement[] {
    const tokenizer = new StreamingXmlTokenizer(xml);
    const stack: Array<{ name: string; start: number; openEnd: number; openTag: string; selfClosing: boolean; parentName: string }> = [];
    const output: OoxmlElement[] = [];
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start') {
        const parent = stack.at(-1)?.name ?? '';
        const frame = { name: token.localName, start: token.start, openEnd: token.end, openTag: token.raw, selfClosing: token.selfClosing, parentName: parent };

        if (parent === parentName && token.localName === childName && token.selfClosing) {
          output.push({ name: token.localName, start: token.start, openEnd: token.end, closeStart: token.end, end: token.end, openTag: token.raw, selfClosing: true });
        } else if (!token.selfClosing) stack.push(frame);
        else if (parent === parentName && token.localName === childName) output.push({ name: token.localName, start: token.start, openEnd: token.end, closeStart: token.end, end: token.end, openTag: token.raw, selfClosing: true });
      } else if (token.kind === 'end') {
        const frame = stack.pop();

        if (frame && frame.parentName === parentName && frame.name === childName) {
          output.push({ name: frame.name, start: frame.start, openEnd: frame.openEnd, closeStart: token.start, end: token.end, openTag: frame.openTag, selfClosing: false });
        }
      }
    }

    return output;
  }

  private rootElement(xml: string): OoxmlElement | undefined {
    const tokenizer = new StreamingXmlTokenizer(xml);

    while (true) {
      const token = tokenizer.next();

      if (!token) return undefined;
      if (token.kind === 'start' && !token.selfClosing) return { name: token.localName, start: token.start, openEnd: token.end, closeStart: xml.length, end: xml.length, openTag: token.raw, selfClosing: false };
    }
  }

  private replaceElementContent(xml: string, element: OoxmlElement, contents: string): string {
    if (element.selfClosing) return this.replaceSpan(xml, element.start, element.end, this.expandElement(element, contents));

    return this.replaceSpan(xml, element.openEnd, element.closeStart, contents);
  }

  private expandElement(element: OoxmlElement, contents: string): string {
    const opening = element.openTag.replace(/\s*\/\s*>$/, '>');
    const name = /^<([^\s/>]+)/.exec(opening)?.[1] ?? element.name;

    return `${ opening }${ contents }</${ name }>`;
  }

  private shiftElement(element: OoxmlElement, offset: number): OoxmlElement {
    return { ...element, start: element.start + offset, openEnd: element.openEnd + offset, closeStart: element.closeStart + offset, end: element.end + offset };
  }

  private replaceSpan(xml: string, start: number, end: number, replacement: string): string {
    return `${ xml.slice(0, start) }${ replacement }${ xml.slice(end) }`;
  }

  private validSplit(value: string | undefined): number {
    const split = Number(value ?? 0);

    return Number.isInteger(split) && split > 0 ? split : 0;
  }

  private attributes(tag: string): Record<string, string> {
    const token = new StreamingXmlTokenizer(tag).next();

    return token?.kind === 'start' ? token.attributes : {};
  }

  private elementName(localName: string): string {
    return this.namespacePrefix ? `${ this.namespacePrefix }:${ localName }` : localName;
  }

  private readNamespacePrefix(xml: string, expectedRoot: string): string {
    const tokenizer = new StreamingXmlTokenizer(xml);
    let token: XmlToken | null;

    while ((token = tokenizer.next())) {
      if (token.kind !== 'start') continue;
      if (token.localName !== expectedRoot) throw new Error(`OOXML part root must be ${ expectedRoot }`);
      const separator = token.name.lastIndexOf(':');
      const prefix = separator < 0 ? '' : token.name.slice(0, separator);
      const namespace = token.attributes[prefix ? `xmlns:${ prefix }` : 'xmlns'];

      if (namespace !== 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
        && namespace !== 'http://purl.oclc.org/ooxml/spreadsheetml/main') {
        throw new Error(`OOXML ${ expectedRoot } root has no supported SpreadsheetML namespace declaration`);
      }
      return prefix;
    }

    throw new Error(`OOXML part is missing its ${ expectedRoot } root`);
  }

  private setAttribute(tag: string, name: string, value: string): string {
    const escaped = StreamingXmlTokenizer.escapeAttribute(value);
    const pattern = new RegExp(`(\\s${ name }\\s*=\\s*)(["'])(.*?)\\2`);

    if (pattern.test(tag)) return tag.replace(pattern, `$1"${ escaped }"`);
    const close = /\s*\/?>$/.exec(tag)?.[0] ?? '>';

    return `${ tag.slice(0, -close.length) } ${ name }="${ escaped }"${ close }`;
  }

  private removeAttribute(tag: string, name: string): string {
    return tag.replace(new RegExp(`\\s${ name }\\s*=\\s*(?:"[^"]*"|'[^']*')`), '');
  }

  private cellRef(row: number, col: number): string {
    let value = col + 1;
    let name = '';

    while (value > 0) {
      const digit = (value - 1) % 26;

      name = String.fromCharCode(65 + digit) + name;
      value = Math.floor((value - 1) / 26);
    }

    return `${ name }${ row + 1 }`;
  }

  private toPixels(excelWidth: number): number {
    return Math.round(excelWidth * 7 + 5);
  }

  private toExcelWidth(pixels: number): string {
    return String(Math.round(Math.max(0, (pixels - 5) / 7) * 100) / 100);
  }
}
