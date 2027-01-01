// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Epic C · Sheets as databases. The shared contract every Epic C layer codes against:
 * the schema store inside the .xlsx, the database service, the grid/board/calendar/timeline/form
 * views, connected HTML pages and the agent tools.
 *
 * Storage rules (frozen, see docs/epics/files-sheets-databases.md):
 * - Data rows stay ordinary cells on ordinary sheets. Excel and Numbers open the file as a normal
 *   workbook (C9). Nothing lives in a hidden database.
 * - Every row of a typed sheet carries a stable row id in a hidden trailing column whose header
 *   is SHEET_DB_ROW_ID_HEADER, so links survive sorting, inserting and editing in Excel.
 * - Column types, links, views and page grants live as JSON in the very-hidden sheet
 *   SHEET_DB_SCHEMA_SHEET (chunked down column A, SHEET_DB_JSON_CHUNK chars per cell).
 * - The activity feed lives in the very-hidden sheet SHEET_DB_ACTIVITY_SHEET, one change per row.
 * - Link cells show the linked rows' primary text, comma separated, so Excel still reads well.
 *   The ids behind them live in the schema (SheetDbLinkStore). Two-way: both sides are kept.
 * - People and agents are equal authors. "Owner" is a column value, never a permission.
 *
 * Pure types only: no Vue, no Node, no I/O.
 */

import type { CellValue, SpreadsheetDocument, SpreadsheetEdit } from '../SpreadsheetContracts';

export const SHEET_DB_SCHEMA_SHEET = '_sulla_db';
export const SHEET_DB_ACTIVITY_SHEET = '_sulla_activity';
export const SHEET_DB_ROW_ID_HEADER = '_sulla_row_id';
export const SHEET_DB_LINK_COMPANION_PREFIX = '_sulla_link:';
export const SHEET_DB_JSON_CHUNK = 30000;
export const SHEET_DB_SCHEMA_VERSION = 1;

export type SheetDbColumnType =
  | 'text' | 'number' | 'currency' | 'status' | 'person' | 'date' | 'link'
  | 'rollup' | 'files' | 'checkbox' | 'url' | 'contact';

export interface SheetDbStatusOption { id: string; label: string; color: string }

export interface SheetDbColumnOptions {
  /** status */
  statusOptions?: SheetDbStatusOption[];
  /** currency: ISO 4217 code; number/currency: decimals */
  currency?: string;
  decimals?: number;
  /** date: include time of day */
  withTime?: boolean;
  /** link: target sheet and the paired back-link column on it (two-way, C2) */
  linkTargetSheetId?: string;
  linkPairColumnId?: string;
  /** True only on the automatically-created inverse column; link data remains on its owner. */
  linkBacklink?: boolean;
  /** Hidden same-row cell containing this owning link column's durable row ids. */
  linkCompanionColumnId?: string;
  allowMultiple?: boolean;
  /** rollup: link column on this sheet, column on the target sheet, aggregate */
  rollupLinkColumnId?: string;
  rollupTargetColumnId?: string;
  rollupAggregate?: 'count' | 'sum' | 'avg' | 'min' | 'max' | 'list';
  /** contact: which kind of value */
  contactKind?: 'phone' | 'email' | 'either';
}

export interface SheetDbColumn {
  /** Stable id; survives renames and moves. */
  id: string;
  /** Header text in row 1 of the sheet. The schema tracks it, the cell is the truth for the name. */
  name: string;
  type: SheetDbColumnType;
  options: SheetDbColumnOptions;
  /** The column whose text names a row (shown in link chips, cards, calendar). One per sheet. */
  primary?: boolean;
  /** Formula-backed cells are display-only in typed views. */
  readOnly?: boolean;
  /** Last physical index matched against the header, used only after name matching. */
  lastKnownIndex?: number;
  /** True when no safe physical column mapping can be found in the current workbook. */
  unmapped?: boolean;
}

export interface SheetDbTable {
  /** Workbook sheetId (SheetSummary.id). */
  sheetId: string;
  /** Sheet name retained in database metadata so other spreadsheet apps may renumber sheetIds. */
  sheetName?: string;
  /** Row of headers, zero-based (normally 0). Data starts on the next row. */
  headerRow: number;
  /** Exclusive physical end of the imported row range; appends extend this across internal blank rows. */
  dataEndRow?: number;
  columns: SheetDbColumn[];
}

/** One stored link: a row on one side to rows on the other. Back-links are derived, not stored twice. */
export interface SheetDbLink { columnId: string; fromRowId: string; toRowIds: string[] }

export type SheetDbViewKind = 'grid' | 'board' | 'calendar' | 'timeline' | 'form';

export interface SheetDbFilter {
  columnId: string;
  op: 'is' | 'is-not' | 'contains' | 'empty' | 'not-empty' | 'before' | 'after' | 'between' | 'checked' | 'unchecked';
  value?: string | number | boolean | string[];
}

export interface SheetDbView {
  id: string;
  name: string;
  kind: SheetDbViewKind;
  sheetId: string;
  filters: SheetDbFilter[];
  sort?: { columnId: string; direction: 'asc' | 'desc' }[];
  hiddenColumnIds?: string[];
  /** board: status column that makes the lanes */
  groupByColumnId?: string;
  /** calendar/timeline: start (and end) date columns */
  dateColumnId?: string;
  endDateColumnId?: string;
  /** form: columns shown, in order */
  formColumnIds?: string[];
}

/** C7/C8: what one connected HTML page may do with one sheet. Enforced by the bridge, not the page. */
export interface SheetDbPageGrant {
  id: string;
  /** Stable Sulla Files identity; pagePath is display-only and can change. */
  pageFileId: string;
  /** Sulla Files path of the HTML page. */
  pagePath: string;
  sheetId: string;
  access: 'read' | 'read-add' | 'read-write';
  /** Only these columns ever leave the bridge. */
  columnIds: string[];
  /** Optional row filter applied before anything is sent. */
  filters?: SheetDbFilter[];
  /** C11: public published copy of exactly these columns. */
  publicLink?: {
    enabled: boolean;
    linkId?: string;
    /** Files object that contains the generated HTML+JSON copy (never the workbook). */
    publishedFileId?: string;
    /** Generated Files path, used to verify/recover the copy during refresh or revoke. */
    publishedPath?: string;
  };
}

export interface SheetDbSchema {
  version: number;
  tables: SheetDbTable[];
  links: SheetDbLink[];
  views: SheetDbView[];
  pages: SheetDbPageGrant[];
  /** Recent add-row idempotency keys, retained in-file so submits survive reopen. */
  recentRequests?: Array<{ requestId: string; rowId: string }>;
}

export interface SheetDbActor { kind: 'person' | 'agent'; id: string; name: string }

export interface SheetDbActivityEntry {
  at: string; // ISO timestamp
  actor: SheetDbActor;
  sheetId: string;
  rowId: string;
  action: 'add-row' | 'update' | 'delete-row' | 'link' | 'unlink' | 'schema';
  columnId?: string;
  before?: string;
  after?: string;
  /** C7/M9: idempotency key for the originating submission, when present. */
  requestId?: string;
  /** Files version id produced by the save that contained this change, when known. */
  versionId?: string;
}

/** A row as views, pages and agents see it: values keyed by column id. */
export interface SheetDbRow {
  rowId: string;
  /** Zero-based sheet row index at read time (not stable; use rowId). */
  rowIndex: number;
  values: Record<string, SheetDbCellValue>;
}

export type SheetDbCellValue =
  | { type: 'empty' }
  | { type: 'text' | 'url' | 'contact' | 'person'; text: string }
  | { type: 'number' | 'currency'; value: number }
  | { type: 'status'; optionId: string; label: string }
  | { type: 'date'; iso: string; end?: string }
  | { type: 'checkbox'; checked: boolean }
  | { type: 'link'; rowIds: string[]; labels: string[] }
  | { type: 'rollup'; value: number | string | null }
  | { type: 'files'; paths: string[] }
  | { type: 'invalid'; raw: CellValue; reason: string };

/** What any caller (grid, board, page bridge, agent tool) asks the database service to do. */
export type SheetDbOperation =
  | { op: 'make-table'; sheetId: string; headerRow?: number }
  | { op: 'add-column'; sheetId: string; column: Omit<SheetDbColumn, 'id'> & { id?: string }; index?: number }
  | { op: 'update-column'; sheetId: string; columnId: string; patch: Partial<Omit<SheetDbColumn, 'id'>> }
  | { op: 'delete-column'; sheetId: string; columnId: string }
  | { op: 'add-row'; sheetId: string; values: Record<string, unknown>; /** idempotency key, C7 one row per submit */ requestId?: string }
  | { op: 'update-row'; sheetId: string; rowId: string; values: Record<string, unknown> }
  | { op: 'delete-row'; sheetId: string; rowId: string }
  | { op: 'set-links'; sheetId: string; columnId: string; rowId: string; toRowIds: string[] }
  | { op: 'save-view'; view: SheetDbView }
  | { op: 'delete-view'; viewId: string }
  | { op: 'save-page-grant'; grant: SheetDbPageGrant }
  | { op: 'delete-page-grant'; grantId: string };

export type SheetDbResult =
  | { ok: true; rowId?: string; columnId?: string; activity: SheetDbActivityEntry[] }
  | { ok: false; reason: string };

export interface SheetDbListOptions {
  viewId?: string;
  filters?: SheetDbFilter[];
  /** Restrict returned values to these columns (page grants, C8). */
  columnIds?: string[];
  offset?: number;
  limit?: number;
}

export interface SheetDbBackLink { sheetId: string; columnId: string; rowIds: string[] }

/**
 * One opened workbook seen as a database. Implemented in shared/spreadsheet/database by the core
 * (wave 1). The grid, views, page bridge and agent tools only use this interface.
 * apply() is all-or-nothing and turns operations into SpreadsheetEdits on the wrapped document;
 * the caller saves through the existing Epic B gateway, which makes the Files version.
 */
export interface SheetDatabase {
  readonly document: SpreadsheetDocument;
  schema(): SheetDbSchema;
  isTable(sheetId: string): boolean;
  listRows(sheetId: string, options?: SheetDbListOptions): SheetDbRow[];
  countRows(sheetId: string, options?: SheetDbListOptions): number;
  getRow(sheetId: string, rowId: string): SheetDbRow | null;
  backLinks(sheetId: string, rowId: string): SheetDbBackLink[];
  activity(sheetId: string, rowId?: string, limit?: number): SheetDbActivityEntry[];
  /** Validate without applying. */
  check(operations: readonly SheetDbOperation[], actor: SheetDbActor): SheetDbResult[];
  apply(operations: readonly SheetDbOperation[], actor: SheetDbActor): SheetDbResult[];
  /** The SpreadsheetEdits the last apply() produced (for the grid to mirror). */
  lastEdits(): readonly SpreadsheetEdit[];
}

export interface SheetDatabaseOpener {
  open(document: SpreadsheetDocument): SheetDatabase;
  /** Reapply stable row/column-id operations after the caller reopens a newer Files version. */
  replay?(document: SpreadsheetDocument, operations: readonly SheetDbOperation[], actor: SheetDbActor): { database: SheetDatabase; results: SheetDbResult[] };
}
