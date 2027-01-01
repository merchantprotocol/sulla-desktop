// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Epic B · Spreadsheets. The shared contract every spreadsheet layer codes against:
 * the CSV codec, the OOXML package layer, the grid UI and the agent sheet tools.
 *
 * The rule behind every type here: a workbook is its ORIGINAL BYTES plus a list of edits.
 * A codec never re-emits a file from an in-memory model. Saving with no edits returns the
 * original bytes exactly. Anything a codec cannot apply without risking loss is refused
 * with a SpreadsheetBlockedEdit, never written partially.
 *
 * Pure types only: no Vue, no Node, no I/O, so the renderer, the Files web UI and the agent
 * tools can all import it.
 */

export type SpreadsheetFormat = 'csv' | 'xlsx' | 'xlsm';

/** Zero-based cell address on one sheet. */
export interface CellAddress { row: number; col: number }

/** Zero-based inclusive range. */
export interface CellRange { start: CellAddress; end: CellAddress }

export type CellValue =
  | { kind: 'empty' }
  | { kind: 'text'; text: string }
  | { kind: 'number'; value: number; /** Original lexical form, kept so 00123 and 16-digit ids survive. */ raw?: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'error'; code: string /* '#REF!', '#DIV/0!', '#CYCLE!', '#N/A', ... */ }
  | { kind: 'date'; serial: number; raw?: string };

export interface SpreadsheetCell {
  value: CellValue;
  /** Formula text without the leading '=' as stored in the file; absent for constants. */
  formula?: string;
  /** OOXML shared-formula group index, retained when a follower has no formula text. */
  formulaSharedIndex?: string;
  /** Formula package representation that the byte-preserving codec cannot rewrite safely. */
  formulaRepresentation?: 'shared' | 'array' | 'data-table';
  /** True when the engine could not evaluate the formula; the formula is kept, never flattened. */
  unevaluated?: boolean;
  /** Index into the file's own style table; codecs append styles, never renumber. */
  styleRef?: number;
  /** Supported visual properties for the grid; the codec keeps the styleRef authoritative. */
  style?: SpreadsheetCellStyle;
}

/** Readable subset of a cell style, including border edges from an existing workbook. */
export interface SpreadsheetCellStyle extends SpreadsheetStylePatch {
  borderEdges?: { top: boolean; right: boolean; bottom: boolean; left: boolean };
  borderColors?: Partial<Record<'top' | 'right' | 'bottom' | 'left', string>>;
}

export interface SpreadsheetColumnWidth {
  col: number;
  /** Width in layout pixels, matching the grid's column-width API. */
  width: number;
}

/** A feature Sulla shows but does not edit. It is kept byte-for-byte on save. */
export interface PreservedFeature {
  kind: 'macros' | 'pivot' | 'conditional-format' | 'data-validation' | 'comment' | 'threaded-comment'
    | 'defined-name' | 'chart' | 'drawing' | 'table' | 'slicer' | 'sparkline' | 'custom-xml' | 'ext-lst'
    | 'external-link' | 'signature' | 'other';
  /** Sheet name, or null when workbook-wide. */
  sheet: string | null;
  /** Package part name (xlsx) or a short description; shown as "kept as is". */
  detail: string;
}

export interface SheetSummary {
  /** Stable id for the session (xlsx: the workbook sheetId; csv: 'csv'). */
  id: string;
  name: string;
  rowCount: number;
  colCount: number;
  hidden: boolean;
  /** OOXML visibility state; `veryHidden` is not exposed by Excel's Unhide dialog. */
  visibility?: 'visible' | 'hidden' | 'veryHidden';
  /** True for sheets Sulla shows read-only (for example pivot sheets: tab tagged "kept as is"). */
  readOnly: boolean;
  frozen?: { rows: number; cols: number };
}

/** Read side of an opened workbook. Rows are read lazily so 50k-row files stay fast (B12). */
export interface SpreadsheetWorkbookView {
  readonly format: SpreadsheetFormat;
  readonly sheets: readonly SheetSummary[];
  readonly preserved: readonly PreservedFeature[];
  /** Supported native charts attached to workbook sheets. */
  readonly charts?: readonly SpreadsheetChart[];
  /** Native merged-cell ranges, when the file format can represent them. */
  getMergedRanges?(sheetId: string): readonly CellRange[];
  /** Human-readable warnings, e.g. CSV encoding ambiguity (Latin-1 vs Windows-1252). */
  readonly warnings: readonly string[];
  readCell(sheetId: string, address: CellAddress): SpreadsheetCell;
  readRange(sheetId: string, range: CellRange): SpreadsheetCell[][];
}

/** Every edit the grid or an agent can ask for. Codecs apply them as one transaction on save. */
export type SpreadsheetEdit =
  | { op: 'set-cell'; sheetId: string; address: CellAddress; input: string /* what the user typed; '=' starts a formula */ }
  | { op: 'set-cell-value'; sheetId: string; address: CellAddress; value: CellValue; numberFormat?: string }
  | { op: 'set-cell-result'; sheetId: string; address: CellAddress; value: CellValue /* engine-computed cache for a formula cell */; unevaluated?: boolean }
  | { op: 'insert-rows' | 'delete-rows'; sheetId: string; index: number; count: number }
  | { op: 'insert-cols' | 'delete-cols'; sheetId: string; index: number; count: number }
  | { op: 'sort-rows'; sheetId: string; range: CellRange; /** New order of the range's rows, as old row indexes. */ order: number[] }
  | { op: 'add-sheet'; name: string; index: number; /** Caller-selected stable OOXML sheetId when adding a sheet. */ sheetId?: string }
  | { op: 'delete-sheet'; sheetId: string }
  | { op: 'rename-sheet'; sheetId: string; name: string }
  | { op: 'move-sheet'; sheetId: string; index: number }
  // B2 operations. The OOXML codec supports formatting, width and freeze; unsafe merges remain blocked.
  | { op: 'set-style'; sheetId: string; range: CellRange; style: SpreadsheetStylePatch }
  | { op: 'set-col-width'; sheetId: string; col: number; width: number }
  | { op: 'merge' | 'unmerge'; sheetId: string; range: CellRange }
  | { op: 'set-freeze'; sheetId: string; rows: number; cols: number }
  | { op: 'set-sheet-visibility'; sheetId: string; visibility: 'visible' | 'hidden' | 'veryHidden' }
  /** @deprecated Use set-sheet-visibility. Kept while older Epic B callers migrate. */
  | { op: 'set-sheet-state'; sheetId: string; state: 'visible' | 'hidden' | 'veryHidden' }
  | { op: 'set-col-hidden'; sheetId: string; col: number; hidden: boolean }
  | { op: 'add-chart'; sheetId: string; chart: SpreadsheetChartSpec };

export interface SpreadsheetStylePatch {
  bold?: boolean; italic?: boolean; underline?: boolean;
  fontColor?: string; fillColor?: string;
  border?: 'none' | 'all' | 'outer' | 'bottom';
  numberFormat?: string; // Excel format code, e.g. '$#,##0.00', '0%', 'yyyy-mm-dd'
  horizontalAlign?: 'left' | 'center' | 'right'; verticalAlign?: 'top' | 'middle' | 'bottom';
  wrap?: boolean;
}

export interface SpreadsheetChartSpec {
  type: 'bar' | 'line' | 'pie';
  dataRange: CellRange;
  title?: string;
  anchor: CellAddress;
  /** Series references. Codecs may derive these from dataRange when omitted. */
  series?: readonly SpreadsheetChartSeries[];
}

/** One native chart series. Categories, values, and an optional title can live on another sheet. */
export interface SpreadsheetChartSeries {
  name: string;
  sheetId: string;
  categoryRange: CellRange;
  valueRange: CellRange;
  titleRange?: CellRange;
}

/** Read-side chart identity plus the worksheet drawing anchor. */
export interface SpreadsheetChart extends SpreadsheetChartSpec {
  id: string;
  sheetId: string;
  series: readonly SpreadsheetChartSeries[];
}

/** Why an edit was refused. Shown to the human and returned to agents verbatim. */
export interface SpreadsheetBlockedEdit {
  edit: SpreadsheetEdit;
  reason: string;
  /** The feature, sheet or range that made it unsafe, e.g. "pivot 'Sales' reads A1:F200". */
  feature?: string;
}

export type SpreadsheetSaveResult =
  | { ok: true; bytes: Uint8Array; /** True when bytes are the untouched original (no-op save). */ unchanged: boolean }
  | { ok: false; blocked: SpreadsheetBlockedEdit[] };

/** Why a file cannot be opened at all. Checked before any mutation; nothing is overwritten. */
export type SpreadsheetOpenRefusal =
  | { reason: 'password-protected'; message: string }
  | { reason: 'legacy-xls'; message: string }
  | { reason: 'not-a-spreadsheet'; message: string }
  | { reason: 'corrupt'; message: string };

export type SpreadsheetOpenResult =
  | { ok: true; document: SpreadsheetDocument }
  | { ok: false; refusal: SpreadsheetOpenRefusal };

/** An opened file: the read view plus the transactional write path. */
export interface SpreadsheetDocument extends SpreadsheetWorkbookView {
  /** Number of accepted edits in the replayable log, used to track rollback savepoints. */
  readonly editCount:number;
  /** Accepted edits in replay order; consumers use this to keep history and recalculation aligned. */
  readonly edits:readonly SpreadsheetEdit[];
  /** Validate an edit against the current state without applying it (UI greys out / agent gets reason). */
  check(edit: SpreadsheetEdit): SpreadsheetBlockedEdit | null;
  /** Widths of explicitly-sized columns, in grid layout pixels. */
  getColumnWidths?(sheetId: string): readonly SpreadsheetColumnWidth[];
  /** Apply edits in memory. All-or-nothing: if any is blocked, none apply. */
  apply(edits: readonly SpreadsheetEdit[]): SpreadsheetBlockedEdit[];
  /** Produce file bytes. No edits applied => the original bytes, unchanged: true. */
  save(): SpreadsheetSaveResult;
  /** Requests Excel/Numbers to recalculate formula caches when opening the saved OOXML file. */
  requireFullCalculationOnLoad?(): void;
  /** Rebuild this document from its original bytes and the first editCount entries in its log. */
  revertTo?(editCount: number): void;
}

/** One codec per format family (CSV, OOXML). */
export interface SpreadsheetCodec {
  readonly formats: readonly SpreadsheetFormat[];
  open(bytes: Uint8Array, fileName: string): SpreadsheetOpenResult;
  /** Rebase unsaved edits onto a newer source file; unsupported by codecs that omit it. */
  reopen?(newBytes: Uint8Array, edits: readonly SpreadsheetEdit[]): { document: SpreadsheetDocument; blocked: SpreadsheetBlockedEdit[] };
  /** New empty file (B1). xlsm is never created new. */
  create(format: Exclude<SpreadsheetFormat, 'xlsm'>): Uint8Array;
}
