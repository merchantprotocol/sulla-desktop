// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  CellAddress,
  CellRange,
  SpreadsheetBlockedEdit,
  SpreadsheetCell,
  SpreadsheetDocument,
  SpreadsheetEdit,
  SpreadsheetSaveResult,
} from '../SpreadsheetContracts';
import { SpreadsheetTextValuePolicy } from '../SpreadsheetTextValuePolicy';
import { CsvTextEncoding } from './CsvEncoding';
import { CsvLexer } from './CsvLexer';
import type { CsvDelimiter, CsvFieldToken, CsvLineTerminator, CsvRowSpan } from './CsvLexer';

/** A logical column is stable while insertion/deletion changes its displayed index. */
class CsvColumnReference {
  constructor(readonly originalIndex: number | null, readonly insertedByColumnOperation = false) {}
}

interface CsvDocumentState {
  rowIds: number[];
  columns: CsvColumnReference[];
  overrides: Map<number, Map<CsvColumnReference, string>>;
  nextInsertedRowId: number;
}

/** Concatenates byte slices without decoding or rewriting untouched tokens. */
class CsvByteWriter {
  private readonly chunks: Uint8Array[] = [];
  private size = 0;

  add(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.size += bytes.length;
  }

  finish(): Uint8Array {
    const output = new Uint8Array(this.size);
    let offset = 0;

    for (const chunk of this.chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }

    return output;
  }
}

/** CSV workbook view and transactional edit log; the source bytes are never mutated. */
export class CsvSpreadsheetDocument implements SpreadsheetDocument {
  readonly format = 'csv' as const;
  readonly preserved = Object.freeze([]);
  readonly warnings: readonly string[];
  readonly delimiter: CsvDelimiter;
  readonly encoding: CsvTextEncoding['name'];
  readonly dominantLineTerminator: CsvLineTerminator;
  readonly trailingNewline: boolean;
  private readonly originalBytes: Uint8Array;
  private readonly textEncoding: CsvTextEncoding;
  private readonly lexer: CsvLexer;
  private readonly originalRows: readonly CsvRowSpan[];
  private readonly originalColumnCount: number;
  private readonly delimiterBytes: Uint8Array;
  private readonly log: SpreadsheetEdit[] = [];
  private state: CsvDocumentState;
  private readonly sheetName: string;

  constructor(bytes: Uint8Array, fileName: string, private readonly textValuePolicy = new SpreadsheetTextValuePolicy()) {
    this.originalBytes = bytes.slice();
    this.textEncoding = new CsvTextEncoding(this.originalBytes);
    this.encoding = this.textEncoding.name;
    this.lexer = new CsvLexer(this.originalBytes, this.textEncoding);
    this.delimiter = this.lexer.detectDelimiter();
    const scanned = this.lexer.scanRows(this.delimiter);
    this.originalRows = scanned.rows;
    this.originalColumnCount = scanned.maxFieldCount;
    this.dominantLineTerminator = scanned.dominantTerminator;
    this.trailingNewline = scanned.trailingNewline;
    this.warnings = this.textEncoding.warnings;
    this.delimiterBytes = this.textEncoding.encodeAscii(this.delimiter);
    this.sheetName = this.sheetDisplayName(fileName);
    this.state = {
      rowIds: Array.from({ length: this.originalRows.length }, (_value, index) => index),
      columns: Array.from({ length: this.originalColumnCount }, (_value, index) => new CsvColumnReference(index)),
      overrides: new Map(),
      nextInsertedRowId: -1,
    };
  }

  get sheets() {
    return Object.freeze([Object.freeze({
      id: 'csv',
      name: this.sheetName,
      rowCount: this.state.rowIds.length,
      colCount: this.state.columns.length,
      hidden: false,
      readOnly: false,
    })]);
  }

  get edits(): readonly SpreadsheetEdit[] {
    return Object.freeze([...this.log]);
  }

  get editCount():number {
    return this.log.length;
  }

  readCell(sheetId: string, address: CellAddress): SpreadsheetCell {
    this.assertSheet(sheetId);
    if (!Number.isInteger(address.row) || !Number.isInteger(address.col) || address.row < 0 || address.col < 0) {
      return { value: { kind: 'empty' } };
    }

    const rowId = this.state.rowIds[address.row];
    if (rowId === undefined) return { value: { kind: 'empty' } };

    return this.readCellFromTokens(rowId, address.col, rowId >= 0 ? this.rowTokens(rowId) : []);
  }

  readRange(sheetId: string, range: CellRange): SpreadsheetCell[][] {
    this.assertSheet(sheetId);
    if (range.start.row > range.end.row || range.start.col > range.end.col) return [];

    const rows: SpreadsheetCell[][] = [];

    for (let row = range.start.row; row <= range.end.row; row++) {
      const cells: SpreadsheetCell[] = [];
      const rowId = this.state.rowIds[row];
      const tokens = rowId !== undefined && rowId >= 0 ? this.rowTokens(rowId) : [];

      for (let col = range.start.col; col <= range.end.col; col++) {
        cells.push(rowId === undefined ? { value: { kind: 'empty' } } : this.readCellFromTokens(rowId, col, tokens));
      }
      rows.push(cells);
    }

    return rows;
  }

  check(edit: SpreadsheetEdit): SpreadsheetBlockedEdit | null {
    return this.checkAgainstState(edit, this.state);
  }

  apply(edits: readonly SpreadsheetEdit[]): SpreadsheetBlockedEdit[] {
    if (edits.length === 0) return [];

    const candidateEdits = edits.map(edit => this.cloneEdit(edit));
    const candidateState = this.cloneState(this.state);
    const blocked: SpreadsheetBlockedEdit[] = [];

    for (const edit of candidateEdits) {
      const issue = this.checkAgainstState(edit, candidateState);

      if (issue) {
        blocked.push(issue);
        continue;
      }

      this.applyToState(candidateState, edit);
    }

    if (blocked.length > 0) return blocked;

    this.state = candidateState;
    this.log.push(...candidateEdits);

    return [];
  }

  /** Drops every edit after n and replays the remaining log from the immutable bytes. */
  revertTo(n: number): void {
    if (!Number.isInteger(n) || n < 0 || n > this.log.length) {
      throw new RangeError(`CSV edit position must be between 0 and ${ this.log.length }.`);
    }

    const retained = this.log.slice(0, n);
    const rebuilt = this.initialState();

    for (const edit of retained) {
      const blocked = this.checkAgainstState(edit, rebuilt);
      if (blocked) throw new Error(`Cannot replay CSV edit: ${ blocked.reason }`);
      this.applyToState(rebuilt, edit);
    }

    this.log.splice(0, this.log.length, ...retained);
    this.state = rebuilt;
  }

  undo(): boolean {
    if (this.log.length === 0) return false;
    this.revertTo(this.log.length - 1);

    return true;
  }

  save(): SpreadsheetSaveResult {
    if (this.log.length === 0) return { ok: true, bytes: this.originalBytes.slice(), unchanged: true };

    try {
      return { ok: true, bytes: this.serialize(), unchanged: false };
    } catch (error) {
      const edit = this.log[this.log.length - 1];

      return {
        ok: false,
        blocked: [{
          edit,
          reason: error instanceof Error ? error.message : 'CSV could not be encoded without data loss.',
        }],
      };
    }
  }

  private checkAgainstState(edit: SpreadsheetEdit, state: CsvDocumentState): SpreadsheetBlockedEdit | null {
    const blocked = (reason: string): SpreadsheetBlockedEdit => ({ edit, reason });

    if (edit.op === 'add-sheet' || edit.op === 'delete-sheet' || edit.op === 'rename-sheet' || edit.op === 'move-sheet') {
      return blocked('CSV files have a single sheet');
    }

    if (edit.op === 'add-chart') return blocked('CSV files cannot store native charts; save as Excel (.xlsx) to add one.');

    if (edit.op === 'set-style' || edit.op === 'set-col-width' || edit.op === 'merge' || edit.op === 'unmerge'
      || edit.op === 'set-freeze') {
      return blocked("CSV can't store formatting");
    }

    if (edit.op === 'set-cell-result') {
      return blocked('CSV stores typed cell input literally and does not store a separate calculated result.');
    }

    if ('sheetId' in edit && edit.sheetId !== 'csv') return blocked('CSV files have a single sheet');

    if (edit.op === 'set-cell') {
      if (!Number.isInteger(edit.address.row) || !Number.isInteger(edit.address.col)
        || edit.address.row < 0 || edit.address.col < 0) return blocked('Cell addresses must be zero-based non-negative integers.');
      const encoded = this.textEncoding.encode(edit.input);

      if (!encoded.ok) {
        const hex = encoded.codePoint.toString(16).toUpperCase().padStart(4, '0');

        return blocked(`Character U+${ hex } cannot be encoded as ${ this.encoding }; save as UTF-8 to keep it.`);
      }

      return null;
    }

    if (edit.op === 'insert-rows' || edit.op === 'delete-rows') {
      const maximum = edit.op === 'insert-rows' ? state.rowIds.length : state.rowIds.length - 1;
      const end = edit.index + edit.count;

      if (!Number.isInteger(edit.index) || !Number.isInteger(edit.count) || edit.count < 1 || edit.index < 0
        || edit.index > maximum || (edit.op === 'delete-rows' && end > state.rowIds.length)) {
        return blocked('The requested row range is outside the CSV grid.');
      }

      return null;
    }

    if (edit.op === 'insert-cols' || edit.op === 'delete-cols') {
      const maximum = edit.op === 'insert-cols' ? state.columns.length : state.columns.length - 1;
      const end = edit.index + edit.count;

      if (edit.op === 'delete-cols' && edit.count >= state.columns.length) {
        return blocked('A CSV record must retain at least one column.');
      }
      if (!Number.isInteger(edit.index) || !Number.isInteger(edit.count) || edit.count < 1 || edit.index < 0
        || edit.index > maximum || (edit.op === 'delete-cols' && end > state.columns.length)) {
        return blocked('The requested column range is outside the CSV grid.');
      }

      return null;
    }

    if (edit.op === 'sort-rows') {
      const start = edit.range.start.row;
      const end = edit.range.end.row;
      const rowCount = end - start + 1;

      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end >= state.rowIds.length
        || edit.range.start.col < 0 || edit.range.end.col < edit.range.start.col || edit.order.length !== rowCount) {
        return blocked('The sort range must start below the header row and contain a valid row order.');
      }

      const seen = new Set<number>();

      for (const rowIndex of edit.order) {
        if (!Number.isInteger(rowIndex) || rowIndex < start || rowIndex > end || seen.has(rowIndex)) {
          return blocked('The sort order must contain each source row in the selected range exactly once.');
        }
        seen.add(rowIndex);
      }

      return null;
    }

    return blocked('This edit is not supported by CSV.');
  }

  private applyToState(state: CsvDocumentState, edit: SpreadsheetEdit): void {
    if (edit.op === 'set-cell') {
      while (state.rowIds.length <= edit.address.row) state.rowIds.push(state.nextInsertedRowId--);
      while (state.columns.length <= edit.address.col) state.columns.push(new CsvColumnReference(null));

      const rowId = state.rowIds[edit.address.row];
      const column = state.columns[edit.address.col];
      let rowOverrides = state.overrides.get(rowId);

      if (!rowOverrides) {
        rowOverrides = new Map();
        state.overrides.set(rowId, rowOverrides);
      }
      rowOverrides.set(column, edit.input);

      return;
    }

    if (edit.op === 'insert-rows') {
      const inserted = Array.from({ length: edit.count }, () => state.nextInsertedRowId--);
      state.rowIds.splice(edit.index, 0, ...inserted);

      return;
    }

    if (edit.op === 'delete-rows') {
      const removed = state.rowIds.splice(edit.index, edit.count);
      for (const rowId of removed) state.overrides.delete(rowId);

      return;
    }

    if (edit.op === 'insert-cols') {
      const inserted = Array.from({ length: edit.count }, () => new CsvColumnReference(null, true));
      state.columns.splice(edit.index, 0, ...inserted);

      return;
    }

    if (edit.op === 'delete-cols') {
      const removed = new Set(state.columns.splice(edit.index, edit.count));

      for (const [rowId, rowOverrides] of state.overrides) {
        for (const column of removed) rowOverrides.delete(column);
        if (rowOverrides.size === 0) state.overrides.delete(rowId);
      }

      return;
    }

    if (edit.op === 'sort-rows') {
      const sorted = edit.order.map(rowIndex => state.rowIds[rowIndex]);
      state.rowIds.splice(edit.range.start.row, sorted.length, ...sorted);
    }
  }

  private serialize(): Uint8Array {
    const writer = new CsvByteWriter();
    writer.add(this.textEncoding.byteOrderMark);

    for (let position = 0; position < this.state.rowIds.length; position++) {
      const rowId = this.state.rowIds[position];
      const terminator = this.outputTerminator(rowId, position);
      const originalRow = rowId >= 0 ? this.originalRows[rowId] : undefined;
      const rowOverrides = this.state.overrides.get(rowId);
      const canCopyWholeRow = originalRow !== undefined && !rowOverrides && this.hasOriginalColumns()
        && terminator === this.sourceTerminator(originalRow);

      if (canCopyWholeRow) {
        writer.add(this.originalBytes.subarray(originalRow.start, originalRow.terminatorStart + originalRow.terminatorLength));
        continue;
      }

      this.writeRowContent(writer, rowId, originalRow, rowOverrides);
      if (terminator) writer.add(this.textEncoding.encodeAscii(terminator));
    }

    return writer.finish();
  }

  private writeRowContent(
    writer: CsvByteWriter,
    rowId: number,
    originalRow: CsvRowSpan | undefined,
    rowOverrides: Map<CsvColumnReference, string> | undefined,
  ): void {
    const tokens = originalRow ? this.lexer.tokenize(originalRow, this.delimiter) : [];
    let finalColumn = -1;

    for (let index = 0; index < this.state.columns.length; index++) {
      const column = this.state.columns[index];
      if ((column.originalIndex !== null && column.originalIndex < tokens.length) || rowOverrides?.has(column)) finalColumn = index;
    }

    if (finalColumn < 0) finalColumn = 0;

    // A blank inserted column immediately after this row's existing cells needs
    // a trailing delimiter to survive a CSV round trip. Keep ragged rows ragged
    // when an inserted column is farther to the right than their implicit blanks.
    for (let index = finalColumn + 1; index < this.state.columns.length; index++) {
      if (this.state.columns[index].insertedByColumnOperation && index === finalColumn + 1) finalColumn = index;
    }

    for (let currentColumn = 0; currentColumn <= finalColumn; currentColumn++) {
      if (currentColumn > 0) writer.add(this.delimiterBytes);

      const column = this.state.columns[currentColumn];
      const sourceToken = column?.originalIndex === null || column === undefined ? undefined : tokens[column.originalIndex];
      const override = column ? rowOverrides?.get(column) : undefined;

      if (override !== undefined && sourceToken && this.lexer.decodeToken(sourceToken) === override) {
        writer.add(this.originalBytes.subarray(sourceToken.start, sourceToken.end));
      } else if (override !== undefined) {
        const encodedToken = this.encodeField(override, sourceToken?.quoted ?? false);
        writer.add(encodedToken);
      } else if (sourceToken) {
        writer.add(this.originalBytes.subarray(sourceToken.start, sourceToken.end));
      }
    }
  }

  private encodeField(value: string, preserveQuotes: boolean): Uint8Array {
    const requiresQuotes = preserveQuotes || value.includes(this.delimiter) || value.includes('"')
      || value.includes('\r') || value.includes('\n') || value.trim() !== value;
    const rendered = requiresQuotes ? `"${ value.replace(/"/g, '""') }"` : value;
    const encoded = this.textEncoding.encode(rendered);

    if (!encoded.ok) {
      const hex = encoded.codePoint.toString(16).toUpperCase().padStart(4, '0');

      throw new Error(`Character U+${ hex } cannot be encoded as ${ this.encoding }; save as UTF-8 to keep it.`);
    }

    return encoded.bytes;
  }

  private outputTerminator(rowId: number, position: number): CsvLineTerminator {
    const original = rowId >= 0 ? this.originalRows[rowId] : undefined;
    const defaultTerminator = this.dominantLineTerminator || '\n';
    let terminator = original ? this.sourceTerminator(original) : defaultTerminator;

    if (position < this.state.rowIds.length - 1 && !terminator) terminator = defaultTerminator;
    if (position === this.state.rowIds.length - 1) {
      // A final inserted blank record needs its own terminator or the lexer will
      // treat it as no record at all after reopen (for example, `a\n` is one row).
      terminator = this.trailingNewline || rowId < 0 ? terminator || defaultTerminator : '';
    }

    return terminator;
  }

  private sourceTerminator(row: CsvRowSpan): CsvLineTerminator {
    if (row.terminatorLength === 0) return '';
    const first = this.textEncoding.codeAt(this.originalBytes, row.terminatorStart);

    if (first === 0x0d && row.terminatorLength === this.textEncoding.codeUnitWidth * 2) return '\r\n';

    return first === 0x0d ? '\r' : '\n';
  }

  private hasOriginalColumns(): boolean {
    if (this.state.columns.length !== this.originalColumnCount) return false;

    return this.state.columns.every((column, index) => column.originalIndex === index);
  }

  private rowTokens(rowId: number): CsvFieldToken[] {
    const row = this.originalRows[rowId];

    return row ? this.lexer.tokenize(row, this.delimiter) : [];
  }

  private readCellFromTokens(rowId: number, currentColumn: number, tokens: readonly CsvFieldToken[]): SpreadsheetCell {
    if (!Number.isInteger(currentColumn) || currentColumn < 0) return { value: { kind: 'empty' } };
    const column = this.state.columns[currentColumn];

    if (!column) return { value: { kind: 'empty' } };

    const override = this.state.overrides.get(rowId)?.get(column);
    if (override !== undefined) return this.cellFromText(override);
    if (rowId < 0 || column.originalIndex === null) return this.cellFromText('');

    const token = tokens[column.originalIndex];

    return token ? this.cellFromText(this.lexer.decodeToken(token)) : { value: { kind: 'empty' } };
  }

  private cellFromText(text:string):SpreadsheetCell {
    const number = this.textValuePolicy.parsePlainNumber(text);
    const numberFormat = number === undefined ? undefined : this.textValuePolicy.numberFormatFor(text);

    return number === undefined
      ? { value:{ kind:'text', text } }
      : {
        value:{ kind:'number', value:number, raw:text },
        ...(numberFormat ? { style:{ numberFormat } } : {}),
      };
  }

  private initialState(): CsvDocumentState {
    return {
      rowIds: Array.from({ length: this.originalRows.length }, (_value, index) => index),
      columns: Array.from({ length: this.originalColumnCount }, (_value, index) => new CsvColumnReference(index)),
      overrides: new Map(),
      nextInsertedRowId: -1,
    };
  }

  private cloneState(state: CsvDocumentState): CsvDocumentState {
    const overrides = new Map<number, Map<CsvColumnReference, string>>();

    for (const [rowId, cells] of state.overrides) overrides.set(rowId, new Map(cells));

    return {
      rowIds: [...state.rowIds],
      columns: [...state.columns],
      overrides,
      nextInsertedRowId: state.nextInsertedRowId,
    };
  }

  private cloneEdit(edit: SpreadsheetEdit): SpreadsheetEdit {
    if (edit.op === 'set-cell') return Object.freeze({ ...edit, address: Object.freeze({ ...edit.address }) });
    if (edit.op === 'sort-rows') {
      return Object.freeze({ ...edit, range: Object.freeze({ start: Object.freeze({ ...edit.range.start }), end: Object.freeze({ ...edit.range.end }) }), order: Object.freeze([...edit.order]) as unknown as number[] });
    }
    if (edit.op === 'set-style') {
      return Object.freeze({ ...edit, range: Object.freeze({ start: Object.freeze({ ...edit.range.start }), end: Object.freeze({ ...edit.range.end }) }), style: Object.freeze({ ...edit.style }) });
    }
    if (edit.op === 'set-cell-result') return Object.freeze({ ...edit, address: Object.freeze({ ...edit.address }), value: Object.freeze({ ...edit.value }) });

    return Object.freeze({ ...edit });
  }

  private assertSheet(sheetId: string): void {
    if (sheetId !== 'csv') throw new RangeError('CSV files have a single sheet id: "csv".');
  }

  private sheetDisplayName(fileName: string): string {
    const name = fileName.split(/[\\/]/).pop() || fileName;

    return name.replace(/\.csv$/i, '') || 'CSV';
  }
}
