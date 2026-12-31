// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellAddress, CellValue, SpreadsheetCell } from '../SpreadsheetContracts';
import { FormulaTextMapper } from './FormulaTextMapper';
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
interface MutableCell {
  token: XmlToken;
  formula: string;
  hasFormula: boolean;
  formulaType?: string;
  value: string;
  inlineText: string;
  target: 'formula' | 'value' | 'inline' | null;
}

/** Parses and narrowly patches one worksheet XML part with a streaming tokenizer. */
export class OoxmlWorksheetPart {
  readonly xml: string;
  readonly originalBytes: Uint8Array;
  readonly cells = new Map<string, OoxmlCellNode>();
  readonly rows = new Map<number, OoxmlRowNode>();
  rowCount = 0;
  colCount = 0;
  private readonly textCodec = new XmlTextCodec();
  private sheetDataOpenEnd = -1;
  private sheetDataCloseStart = -1;
  private sheetDataSelfClosing = false;
  private sheetDataOpenTag = '';
  private sheetDataClosingName = 'sheetData';
  private dimensionTag = '';

  constructor(
    bytes: Uint8Array,
    private readonly sharedStrings: readonly string[],
    private readonly formulas: FormulaTextMapper,
  ) {
    this.originalBytes = new Uint8Array(bytes);
    this.xml = this.textCodec.decode(bytes);
    this.parse();
  }

  cellKey(address: CellAddress): string {
    return `${ address.row }:${ address.col }`;
  }

  ref(address: CellAddress): string {
    return `${ this.columnName(address.col) }${ address.row + 1 }`;
  }

  write(overrides: ReadonlyMap<string, SpreadsheetCell | null>): Uint8Array {
    if (!overrides.size) return new Uint8Array(this.originalBytes);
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
      const replacement = this.serializeCell(value, address, node);

      if (node) patches.push({ start: node.start, end: node.end, replacement });
      else {
        const row = address.row + 1;
        const values = insertions.get(String(row)) ?? [];

        values.push({ address, cell: value });
        insertions.set(String(row), values);
        finalCells.set(this.ref(address), { ref: this.ref(address), address, cell: value, raw: replacement, openingTag: '', closingName: 'c', start: 0, end: 0, selfClosing: false });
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
      const rowXml = `<row r="${ rowIndex }">${ values.sort((left, right) => left.address.col - right.address.col).map(item => this.serializeCell(item.cell, item.address, null)).join('') }</row>`;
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
    const max = this.maximumAddress(finalCells);

    if (this.dimensionTag && max) {
      const updated = this.setAttribute(this.dimensionTag, 'ref', `${ this.columnName(0) }1:${ this.columnName(max.col) }${ max.row + 1 }`);

      if (updated !== this.dimensionTag) {
        const start = this.xml.indexOf(this.dimensionTag);

        if (start >= 0) patches.push({ start, end: start + this.dimensionTag.length, replacement: updated });
      }
    }
    const result = this.applyPatches(this.xml, patches);

    return this.textCodec.encode(result, this.originalBytes);
  }

  private parse(): void {
    const tokenizer = new StreamingXmlTokenizer(this.xml);
    let currentRow: { index: number; start: number; closeStart: number; end: number } | null = null;
    let currentCell: MutableCell | null = null;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'dimension') this.dimensionTag = token.raw;
      if (token.kind === 'start' && token.localName === 'sheetData') {
        this.sheetDataOpenEnd = token.end;
        this.sheetDataOpenTag = token.raw;
        this.sheetDataClosingName = token.name;
        this.sheetDataSelfClosing = token.selfClosing;
        if (token.selfClosing) this.sheetDataCloseStart = token.end;
      }
      if (token.kind === 'end' && token.localName === 'sheetData') this.sheetDataCloseStart = token.start;
      if (token.kind === 'start' && token.localName === 'row') {
        const index = Number(token.attributes.r);

        if (Number.isFinite(index) && index > 0) {
          currentRow = { index, start: token.start, closeStart: token.end, end: token.end, openingTag: token.raw, closingName: token.name, selfClosing: token.selfClosing };
          this.rowCount = Math.max(this.rowCount, index);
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
        currentCell = { token, formula: '', hasFormula: false, value: '', inlineText: '', target: null };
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
        currentCell.target = 'formula';
      } else if (token.kind === 'start' && token.localName === 'v') currentCell.target = 'value';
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
    const ref = source.token.attributes.r;
    const address = ref ? this.address(ref) : null;

    if (!address || !ref) return;
    const type = source.token.attributes.t ?? '';
    let value: CellValue = { kind: 'empty' };
    const scalar = type === 'inlineStr' ? source.inlineText : source.value;

    if (type === 'inlineStr') value = { kind: 'text', text: source.inlineText };
    else if (type === 's') value = { kind: 'text', text: this.sharedStrings[Number(source.value)] ?? '' };
    else if (type === 'str') value = source.value ? { kind: 'text', text: source.value } : { kind: 'empty' };
    else if (type === 'b') value = { kind: 'boolean', value: source.value === '1' };
    else if (type === 'e') value = { kind: 'error', code: source.value };
    else if (scalar !== '') {
      const parsed = Number(scalar);

      value = Number.isFinite(parsed) ? { kind: 'number', value: parsed, raw: scalar } : { kind: 'text', text: scalar };
    }
    const cell: SpreadsheetCell = {
      value,
      ...(source.hasFormula ? { formula: this.formulas.toDisplay(source.formula) } : {}),
      ...(source.hasFormula && source.formulaType && source.formulaType !== 'normal' ? { unevaluated: true } : {}),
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
    const openingName = node ? /^<([^\s/>]+)/.exec(node.openingTag)?.[1] ?? 'c' : 'c';
    let opening = node?.openingTag ?? `<${ openingName } r="${ ref }"/>`;

    opening = this.setAttribute(opening, 'r', ref);
    if (cell.styleRef !== undefined) opening = this.setAttribute(opening, 's', String(cell.styleRef));
    let type = '';
    let contents = '';

    if (cell.formula !== undefined) {
      if (cell.value.kind === 'text') type = 'str';
      if (cell.value.kind === 'boolean') type = 'b';
      if (cell.value.kind === 'error') type = 'e';
      contents = `<f>${ StreamingXmlTokenizer.escapeText(this.formulas.toStored(cell.formula)) }</f>${ this.valueXml(cell.value) }`;
    } else if (cell.value.kind === 'text') {
      type = 'inlineStr';
      contents = `<is><t xml:space="preserve">${ StreamingXmlTokenizer.escapeText(cell.value.text) }</t></is>`;
    } else {
      if (cell.value.kind === 'boolean') type = 'b';
      if (cell.value.kind === 'error') type = 'e';
      contents = this.valueXml(cell.value);
    }
    opening = type ? this.setAttribute(opening, 't', type) : this.removeAttribute(opening, 't');
    opening = opening.replace(/\s*\/\s*>$/, '>');
    const closing = `</${ node?.closingName ?? openingName }>`;

    return `${ opening }${ contents }${ closing }`;
  }

  private valueXml(value: CellValue): string {
    switch (value.kind) {
    case 'empty': return '<v></v>';
    case 'text': return `<v>${ StreamingXmlTokenizer.escapeText(value.text) }</v>`;
    case 'number': return `<v>${ StreamingXmlTokenizer.escapeText(value.raw ?? String(value.value)) }</v>`;
    case 'date': return `<v>${ StreamingXmlTokenizer.escapeText(value.raw ?? String(value.serial)) }</v>`;
    case 'boolean': return `<v>${ value.value ? '1' : '0' }</v>`;
    case 'error': return `<v>${ StreamingXmlTokenizer.escapeText(value.code) }</v>`;
    }
  }

  private setAttribute(tag: string, name: string, value: string): string {
    const escaped = StreamingXmlTokenizer.escapeAttribute(value);
    const pattern = new RegExp(`(\\s${ name }\\s*=\\s*)([\"'])(.*?)\\2`);

    if (pattern.test(tag)) return tag.replace(pattern, `$1"${ escaped }"`);
    const close = /\s*\/?>$/.exec(tag)?.[0] ?? '>';

    return `${ tag.slice(0, -close.length) } ${ name }="${ escaped }"${ close }`;
  }

  private removeAttribute(tag: string, name: string): string {
    return tag.replace(new RegExp(`\\s${ name }\\s*=\\s*(?:"[^"]*"|'[^']*')`), '');
  }

  private applyPatches(xml: string, patches: Array<{ start: number; end: number; replacement: string }>): string {
    let output = xml;

    for (const patch of patches.sort((left, right) => right.start - left.start || right.end - left.end)) {
      output = `${ output.slice(0, patch.start) }${ patch.replacement }${ output.slice(patch.end) }`;
    }

    return output;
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
}
