// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellValue, SpreadsheetDocument, SpreadsheetEdit } from '../SpreadsheetContracts';
import {
  SHEET_DB_ACTIVITY_SHEET, SHEET_DB_JSON_CHUNK, SHEET_DB_ROW_ID_HEADER, SHEET_DB_SCHEMA_SHEET, SHEET_DB_SCHEMA_VERSION,
  type SheetDbActor, type SheetDbActivityEntry, type SheetDbSchema, type SheetDbTable,
} from './SheetDatabaseContracts';

const ACTIVITY_HEADERS = ['at', 'actorKind', 'actorId', 'actorName', 'sheetId', 'rowId', 'action', 'columnId', 'before', 'after', 'versionId', 'requestId'];

/** Stable-enough workbook ids without depending on Node or a process-wide singleton. */
export class SheetDbIdFactory {
  private counter = 0;

  constructor(private readonly random: () => number = Math.random, private readonly now: () => number = Date.now) {}

  create(prefix: string): string {
    this.counter++;
    return `${ prefix }_${ this.now().toString(36) }_${ this.counter.toString(36) }_${ Math.floor(this.random() * 0x100000000).toString(36) }`;
  }
}

/** Reads and writes the versioned JSON schema in `_sulla_db`. */
export class SheetDbSchemaStore {
  private readonly sheetIdRemappingsValue = new Map<string, string>();

  constructor(private readonly document: SpreadsheetDocument) {}

  read(): SheetDbSchema {
    const sheet = this.document.sheets.find(item => item.name === SHEET_DB_SCHEMA_SHEET);

    if (!sheet) return this.empty();
    let json = '';

    for (let row = 0; row < sheet.rowCount; row++) {
      const value = this.document.readCell(sheet.id, { row, col: 0 }).value;
      const chunk = value.kind === 'text' ? value.text : value.kind === 'number' ? String(value.value) : '';

      if (!chunk) break;
      if (chunk.length > SHEET_DB_JSON_CHUNK) throw new Error('Sulla sheet database metadata has an oversized JSON chunk');
      json += chunk;
    }
    if (!json) return this.empty();
    let parsed: unknown;

    try { parsed = JSON.parse(json); }
    catch { throw new Error('Sulla sheet database metadata is malformed; the workbook was left unchanged'); }
    if (!this.isSchema(parsed)) throw new Error('Sulla sheet database metadata has an unsupported or malformed schema');
    if (parsed.version !== SHEET_DB_SCHEMA_VERSION) throw new Error(`Unsupported Sulla sheet database schema version ${ parsed.version }`);
    parsed.recentRequests ??= [];

    return this.rebindSheetIdentities(parsed);
  }

  sheetIdRemappings(): ReadonlyMap<string, string> {
    return new Map(this.sheetIdRemappingsValue);
  }

  planWrite(schema: SheetDbSchema): SpreadsheetEdit[] {
    const ensure = this.ensureSheet(SHEET_DB_SCHEMA_SHEET, []);
    const edits = [...ensure.edits];
    const json = JSON.stringify({ ...schema, version: SHEET_DB_SCHEMA_VERSION });
    const chunks = this.chunks(json, SHEET_DB_JSON_CHUNK);
    const existing = this.document.sheets.find(item => item.id === ensure.sheetId);
    const oldCount = existing?.rowCount ?? 0;

    for (let row = 0; row < Math.max(chunks.length, oldCount); row++) {
      const chunk = chunks[row] ?? '';
      const current = existing ? this.document.readCell(existing.id, { row, col: 0 }).value : { kind: 'empty' as const };
      const currentText = current.kind === 'text' ? current.text : current.kind === 'number' ? String(current.value) : '';

      if (currentText !== chunk) edits.push({ op: 'set-cell-value', sheetId: ensure.sheetId, address: { row, col: 0 }, value: chunk ? { kind: 'text', text: chunk } : { kind: 'empty' } });
    }

    return edits;
  }

  private ensureSheet(name: string, pending: readonly SpreadsheetEdit[]): { sheetId: string; edits: SpreadsheetEdit[] } {
    const existing = this.document.sheets.find(item => item.name === name);

    if (existing) return {
      sheetId: existing.id,
      edits: existing.visibility === 'veryHidden' ? [] : [{ op: 'set-sheet-visibility', sheetId: existing.id, visibility: 'veryHidden' }],
    };
    const planned = pending.find((edit): edit is Extract<SpreadsheetEdit, { op: 'add-sheet' }> => edit.op === 'add-sheet' && edit.name === name);

    if (planned) return { sheetId: planned.sheetId ?? '', edits: [] };
    const sheetId = this.nextSheetId(pending);

    return {
      sheetId,
      edits: [
        { op: 'add-sheet', name, index: this.document.sheets.length + pending.filter(edit => edit.op === 'add-sheet').length, sheetId },
        { op: 'set-sheet-visibility', sheetId, visibility: 'veryHidden' },
      ],
    };
  }

  private nextSheetId(pending: readonly SpreadsheetEdit[]): string {
    const ids = [...this.document.sheets.map(sheet => Number(sheet.id)), ...pending.flatMap(edit => edit.op === 'add-sheet' ? [Number(edit.sheetId)] : [])];
    const max = Math.max(0, ...ids.filter(Number.isFinite));

    return String(max + 1);
  }

  private chunks(value: string, size: number): string[] {
    const output: string[] = [];

    for (let index = 0; index < value.length;) {
      let end = Math.min(value.length, index + size);
      const last = value.charCodeAt(end - 1);
      const next = value.charCodeAt(end);

      if (end < value.length && last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--;
      if (end === index) end = Math.min(value.length, index + 2);
      output.push(value.slice(index, end));
      index = end;
    }
    return output.length ? output : [''];
  }

  private empty(): SheetDbSchema {
    return { version: SHEET_DB_SCHEMA_VERSION, tables: [], links: [], views: [], pages: [], recentRequests: [] };
  }

  private rebindSheetIdentities(schema: SheetDbSchema): SheetDbSchema {
    this.sheetIdRemappingsValue.clear();
    const claimedSheetIds = new Set<string>();
    const bound = new Map<SheetDbTable, SpreadsheetDocument['sheets'][number]>();
    const claim = (table: SheetDbTable, sheet: SpreadsheetDocument['sheets'][number] | undefined): void => {
      if (!sheet || bound.has(table) || claimedSheetIds.has(sheet.id)) return;
      bound.set(table, sheet);
      claimedSheetIds.add(sheet.id);
    };

    // Pass 1: the stored sheet name (stable across apps that renumber sheetIds).
    for (const table of schema.tables) {
      if (!table.sheetName) continue;
      claim(table, this.document.sheets.find(sheet => sheet.name === table.sheetName));
    }
    // Pass 2: the stored sheet id, when that sheet carries this table's headers.
    for (const table of schema.tables) {
      if (bound.has(table)) continue;
      claim(table, this.document.sheets.find(sheet => sheet.id === table.sheetId && !claimedSheetIds.has(sheet.id) && this.matchesTableHeaders(table, sheet.id)));
    }
    // Pass 3: a unique sheet carrying every typed header (the sheet was renamed and renumbered elsewhere).
    for (const table of schema.tables) {
      if (!bound.has(table)) claim(table, this.findMatchingTableSheet(table, claimedSheetIds));
    }
    // Legacy schemas without names keep their old id when it is still free; anything else stays unbound
    // rather than drawing this table over a different sheet.
    for (const table of schema.tables) {
      if (bound.has(table)) continue;
      const legacy = !table.sheetName ? this.document.sheets.find(sheet => sheet.id === table.sheetId && !claimedSheetIds.has(sheet.id)) : undefined;

      if (legacy) claim(table, legacy);
      else if (this.document.sheets.some(sheet => sheet.id === table.sheetId)) this.sheetIdRemappingsValue.set(table.sheetId, `unbound:${ table.sheetId }`);
    }
    for (const table of schema.tables) {
      const sheet = bound.get(table);

      if (!sheet) {
        const unbound = this.sheetIdRemappingsValue.get(table.sheetId);

        if (unbound) table.sheetId = unbound;
        continue;
      }
      if (table.sheetId !== sheet.id) this.sheetIdRemappingsValue.set(table.sheetId, sheet.id);
      table.sheetId = sheet.id;
      table.sheetName = sheet.name;
    }

    const resolveSheetId = (sheetId: string): string => this.sheetIdRemappingsValue.get(sheetId) ?? sheetId;

    for (const table of schema.tables) {
      for (const column of table.columns) {
        const target = column.options.linkTargetSheetId;

        if (target) column.options.linkTargetSheetId = resolveSheetId(target);
      }
    }
    for (const view of schema.views) view.sheetId = resolveSheetId(view.sheetId);
    for (const page of schema.pages) page.sheetId = resolveSheetId(page.sheetId);

    return schema;
  }

  private findMatchingTableSheet(table: SheetDbTable, claimedSheetIds: ReadonlySet<string>): SpreadsheetDocument['sheets'][number] | undefined {
    const matches = this.document.sheets.filter(sheet => !claimedSheetIds.has(sheet.id) && this.matchesTableHeaders(table, sheet.id));

    return matches.length === 1 ? matches[0] : undefined;
  }

  private matchesTableHeaders(table: SheetDbTable, sheetId: string): boolean {
    const sheet = this.document.sheets.find(item => item.id === sheetId);

    if (!sheet) return false;
    const headers = this.document.readRange(sheetId, {
      start: { row: table.headerRow, col: 0 },
      end: { row: table.headerRow, col: Math.max(0, sheet.colCount - 1) },
    })[0] ?? [];
    const headerNames = headers.map(cell => this.cellText(cell.value).trim());
    const hasRowId = headerNames.includes(SHEET_DB_ROW_ID_HEADER);
    const matchedColumns = table.columns.filter(column => headerNames.includes(column.name.trim())).length;

    return hasRowId && table.columns.length > 0 && matchedColumns === table.columns.length;
  }

  private cellText(value: CellValue): string {
    if (value.kind === 'text') return value.text;
    if (value.kind === 'number') return String(value.value);
    if (value.kind === 'boolean') return String(value.value);
    return '';
  }

  private isSchema(value: unknown): value is SheetDbSchema {
    if (!this.isRecord(value)) return false;
    const schema = value as Partial<SheetDbSchema>;

    return Number.isInteger(schema.version) && Array.isArray(schema.tables) && schema.tables.every(table => this.isTable(table))
      && Array.isArray(schema.links) && schema.links.every(link => this.isRecord(link) && typeof link.columnId === 'string'
        && typeof link.fromRowId === 'string' && Array.isArray(link.toRowIds) && link.toRowIds.every(id => typeof id === 'string'))
      && Array.isArray(schema.views) && schema.views.every(view => this.isView(view))
      && Array.isArray(schema.pages) && schema.pages.every(page => this.isGrant(page))
      && (schema.recentRequests === undefined || (Array.isArray(schema.recentRequests) && schema.recentRequests.every(item => this.isRecord(item)
        && typeof item.requestId === 'string' && typeof item.rowId === 'string')));
  }

  private isTable(value: unknown): boolean {
    return this.isRecord(value) && typeof value.sheetId === 'string' && (value.sheetName === undefined || typeof value.sheetName === 'string')
      && Number.isInteger(value.headerRow) && (value.headerRow as number) >= 0
      && Array.isArray(value.columns) && value.columns.every(column => this.isColumn(column));
  }

  private isColumn(value: unknown): boolean {
    if (!this.isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string'
      || !['text', 'number', 'currency', 'status', 'person', 'date', 'link', 'rollup', 'files', 'checkbox', 'url', 'contact'].includes(String(value.type))
      || !this.isRecord(value.options)) return false;
    const options = value.options;

    return (value.primary === undefined || typeof value.primary === 'boolean')
      && (value.readOnly === undefined || typeof value.readOnly === 'boolean')
      && (options.statusOptions === undefined || (Array.isArray(options.statusOptions) && options.statusOptions.every(option => this.isRecord(option)
        && typeof option.id === 'string' && typeof option.label === 'string' && typeof option.color === 'string')))
      && (options.currency === undefined || typeof options.currency === 'string')
      && (options.decimals === undefined || (Number.isInteger(options.decimals) && (options.decimals as number) >= 0 && (options.decimals as number) <= 10))
      && (options.withTime === undefined || typeof options.withTime === 'boolean')
      && (options.linkTargetSheetId === undefined || typeof options.linkTargetSheetId === 'string')
      && (options.linkPairColumnId === undefined || typeof options.linkPairColumnId === 'string')
      && (options.linkBacklink === undefined || typeof options.linkBacklink === 'boolean')
      && (options.linkCompanionColumnId === undefined || typeof options.linkCompanionColumnId === 'string')
      && (options.allowMultiple === undefined || typeof options.allowMultiple === 'boolean')
      && (options.rollupLinkColumnId === undefined || typeof options.rollupLinkColumnId === 'string')
      && (options.rollupTargetColumnId === undefined || typeof options.rollupTargetColumnId === 'string')
      && (options.rollupAggregate === undefined || ['count', 'sum', 'avg', 'min', 'max', 'list'].includes(String(options.rollupAggregate)))
      && (options.contactKind === undefined || ['phone', 'email', 'either'].includes(String(options.contactKind)));
  }

  private isView(value: unknown): boolean {
    return this.isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' && typeof value.sheetId === 'string'
      && ['grid', 'board', 'calendar', 'timeline', 'form'].includes(String(value.kind)) && Array.isArray(value.filters)
      && value.filters.every(filter => this.isFilter(filter))
      && (value.sort === undefined || (Array.isArray(value.sort) && value.sort.every(sort => this.isRecord(sort)
        && typeof sort.columnId === 'string' && ['asc', 'desc'].includes(String(sort.direction)))))
      && ['hiddenColumnIds', 'formColumnIds'].every(key => value[key] === undefined || (Array.isArray(value[key]) && value[key].every(id => typeof id === 'string')));
  }

  private isGrant(value: unknown): boolean {
    return this.isRecord(value) && typeof value.id === 'string' && typeof value.pageFileId === 'string'
      && typeof value.pagePath === 'string' && typeof value.sheetId === 'string'
      && ['read', 'read-add', 'read-write'].includes(String(value.access)) && Array.isArray(value.columnIds) && value.columnIds.every(id => typeof id === 'string')
      && (value.filters === undefined || (Array.isArray(value.filters) && value.filters.every(filter => this.isFilter(filter))))
      && (value.publicLink === undefined || (this.isRecord(value.publicLink) && typeof value.publicLink.enabled === 'boolean'
        && (value.publicLink.linkId === undefined || typeof value.publicLink.linkId === 'string')));
  }

  private isFilter(value: unknown): boolean {
    return this.isRecord(value) && typeof value.columnId === 'string'
      && ['is', 'is-not', 'contains', 'empty', 'not-empty', 'before', 'after', 'between', 'checked', 'unchecked'].includes(String(value.op))
      && (value.value === undefined || typeof value.value === 'string' || typeof value.value === 'number' || typeof value.value === 'boolean'
        || (Array.isArray(value.value) && value.value.every(item => typeof item === 'string')));
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

/** Stores the append-oriented activity feed in `_sulla_activity`, capped at 5,000 entries. */
export class SheetDbActivityStore {
  static readonly limit = 5_000;

  constructor(private readonly document: SpreadsheetDocument) {}

  read(sheetIdRemappings: ReadonlyMap<string, string> = new Map()): SheetDbActivityEntry[] {
    const sheet = this.document.sheets.find(item => item.name === SHEET_DB_ACTIVITY_SHEET);

    if (!sheet) return [];
    const output: SheetDbActivityEntry[] = [];

    for (let row = 1; row < sheet.rowCount; row++) {
      const fields = ACTIVITY_HEADERS.map((_header, col) => this.text(sheet.id, row, col));
      if (!fields[0] || !fields[4] || !fields[6]) continue;
      const actorKind = fields[1] === 'agent' ? 'agent' : 'person';
      const action = fields[6] as SheetDbActivityEntry['action'];

      if (!['add-row', 'update', 'delete-row', 'link', 'unlink', 'schema', 'comment'].includes(action)) continue;
      output.push({
        at: fields[0], actor: { kind: actorKind, id: fields[2], name: fields[3] }, sheetId: sheetIdRemappings.get(fields[4]) ?? fields[4], rowId: fields[5], action,
        ...(fields[7] ? { columnId: fields[7] } : {}), ...(fields[8] ? { before: fields[8] } : {}),
        ...(fields[9] ? { after: fields[9] } : {}), ...(fields[10] ? { versionId: fields[10] } : {}),
        ...(fields[11] ? { requestId: fields[11] } : {}),
      });
    }

    return output.slice(-SheetDbActivityStore.limit);
  }

  planWrite(entries: readonly SheetDbActivityEntry[], previous: readonly SheetDbActivityEntry[], pending: readonly SpreadsheetEdit[]): SpreadsheetEdit[] {
    const clipped = entries.slice(-SheetDbActivityStore.limit);
    const ensured = this.ensureActivitySheet(pending);
    const sheetId = ensured.sheetId;
    const edits = [...ensured.edits];
    const existing = this.document.sheets.find(item => item.id === sheetId);
    const hasHeader = !!existing && ACTIVITY_HEADERS.every((header, col) => this.text(sheetId, 0, col) === header);
    const canAppend = !!existing && hasHeader && previous.length < SheetDbActivityStore.limit && clipped.length >= previous.length
      && previous.every((entry, index) => JSON.stringify(entry) === JSON.stringify(clipped[index]));
    const start = canAppend ? previous.length : 0;
    const rows = canAppend ? clipped.slice(start) : clipped;

    if (!hasHeader) {
      for (const [col, header] of ACTIVITY_HEADERS.entries()) edits.push({ op: 'set-cell-value', sheetId, address: { row: 0, col }, value: { kind: 'text', text: header } });
    }
    for (const [offset, entry] of rows.entries()) {
      const values = this.entryValues(entry);
      const row = start + offset + 1;

      for (const [col, value] of values.entries()) edits.push({ op: 'set-cell-value', sheetId, address: { row, col }, value: value ? { kind: 'text', text: value } : { kind: 'empty' } });
    }
    if (!canAppend && existing) {
      for (let row = clipped.length + 1; row < existing.rowCount; row++) {
        for (let col = 0; col < ACTIVITY_HEADERS.length; col++) edits.push({ op: 'set-cell-value', sheetId, address: { row, col }, value: { kind: 'empty' } });
      }
    }

    return edits;
  }

  private ensureActivitySheet(pending: readonly SpreadsheetEdit[]): { sheetId: string; edits: SpreadsheetEdit[] } {
    const existing = this.document.sheets.find(item => item.name === SHEET_DB_ACTIVITY_SHEET);

    if (existing) return {
      sheetId: existing.id,
      edits: existing.visibility === 'veryHidden' ? [] : [{ op: 'set-sheet-visibility', sheetId: existing.id, visibility: 'veryHidden' }],
    };
    const planned = pending.find((edit): edit is Extract<SpreadsheetEdit, { op: 'add-sheet' }> => edit.op === 'add-sheet' && edit.name === SHEET_DB_ACTIVITY_SHEET);

    if (planned) return { sheetId: planned.sheetId ?? '', edits: [] };
    const ids = [...this.document.sheets.map(sheet => Number(sheet.id)), ...pending.flatMap(edit => edit.op === 'add-sheet' ? [Number(edit.sheetId)] : [])];
    const sheetId = String(Math.max(0, ...ids.filter(Number.isFinite)) + 1);

    return {
      sheetId,
      edits: [
        { op: 'add-sheet', name: SHEET_DB_ACTIVITY_SHEET, index: this.document.sheets.length + pending.filter(edit => edit.op === 'add-sheet').length, sheetId },
        { op: 'set-sheet-visibility', sheetId, visibility: 'veryHidden' },
      ],
    };
  }

  private entryValues(entry: SheetDbActivityEntry): string[] {
    return [entry.at, entry.actor.kind, entry.actor.id, entry.actor.name, entry.sheetId, entry.rowId, entry.action,
      entry.columnId ?? '', this.truncate(entry.before ?? ''), this.truncate(entry.after ?? ''), entry.versionId ?? '', entry.requestId ?? ''];
  }

  private text(sheetId: string, row: number, col: number): string {
    const value = this.document.readCell(sheetId, { row, col }).value;

    if (value.kind === 'text') return value.text;
    if (value.kind === 'number') return String(value.value);
    if (value.kind === 'boolean') return String(value.value);
    return '';
  }

  private truncate(value: string): string {
    return value.length > 500 ? `${ value.slice(0, 497) }...` : value;
  }
}

export class SheetDbActivityEntryFactory {
  constructor(private readonly now: () => Date = () => new Date()) {}

  create(actor: SheetDbActor, sheetId: string, rowId: string, action: SheetDbActivityEntry['action'], options: Partial<Pick<SheetDbActivityEntry, 'columnId' | 'before' | 'after' | 'versionId' | 'requestId'>> = {}): SheetDbActivityEntry {
    const truncate = (value: string | undefined): string | undefined => value === undefined ? undefined : value.length > 500 ? `${ value.slice(0, 497) }...` : value;

    return {
      at: this.now().toISOString(), actor: { ...actor }, sheetId, rowId, action,
      ...(options.columnId ? { columnId: options.columnId } : {}),
      ...(truncate(options.before) === undefined ? {} : { before: truncate(options.before) }),
      ...(truncate(options.after) === undefined ? {} : { after: truncate(options.after) }),
      ...(options.versionId ? { versionId: options.versionId } : {}),
      ...(options.requestId ? { requestId: options.requestId } : {}),
    };
  }
}
