// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellValue, SpreadsheetCell, SpreadsheetStylePatch } from '../SpreadsheetContracts';
import type { SheetDbCellValue, SheetDbColumn } from './SheetDatabaseContracts';

export type SheetDbWriteValue =
  | { ok: true; typed: SheetDbCellValue; cell: CellValue }
  | { ok: false; reason: string };

/** Converts between ordinary Excel cells and the twelve database value types. */
export class SheetDbValueCodec {
  read(column: SheetDbColumn, cell: SpreadsheetCell): SheetDbCellValue {
    const raw = cell.value;

    if (raw.kind === 'empty') return column.type === 'rollup' ? { type: 'rollup', value: null } : { type: 'empty' };
    if (raw.kind === 'error') return this.invalid(raw, `Excel error ${ raw.code } is not a valid ${ column.type } value`);
    const text = raw.kind === 'text' ? raw.text : raw.kind === 'boolean' ? String(raw.value).toUpperCase() : '';

    switch (column.type) {
    case 'text':
      return { type: 'text', text: this.scalarText(raw) };
    case 'person':
      return raw.kind === 'text' && raw.text.trim() ? { type: 'person', text: raw.text } : this.invalid(raw, 'Expected a person or agent name');
    case 'url':
      return raw.kind === 'text' && this.isUrl(raw.text) ? { type: 'url', text: raw.text } : this.invalid(raw, 'Expected an http or https URL');
    case 'contact':
      return raw.kind === 'text' && this.isContact(raw.text, column.options.contactKind ?? 'either')
        ? { type: 'contact', text: raw.text } : this.invalid(raw, 'Expected a valid phone number or email address');
    case 'number':
    case 'currency': {
      const number = raw.kind === 'number' ? raw.value : raw.kind === 'date' ? raw.serial : raw.kind === 'text' ? this.parseNumber(raw.text) : null;

      return number !== null && Number.isFinite(number) ? { type: column.type, value: number } : this.invalid(raw, `Expected a valid ${ column.type } amount`);
    }
    case 'status': {
      if (raw.kind !== 'text') return this.invalid(raw, 'Expected a status option label');
      const option = (column.options.statusOptions ?? []).find(item => item.label.toLocaleLowerCase('en-US') === raw.text.trim().toLocaleLowerCase('en-US'));

      return option ? { type: 'status', optionId: option.id, label: option.label } : this.invalid(raw, 'Value does not match a configured status option');
    }
    case 'date': {
      if (raw.kind !== 'number' && raw.kind !== 'date' && raw.kind !== 'text') return this.invalid(raw, 'Expected an Excel date or ISO date string');
      const iso = raw.kind === 'number' ? this.serialToIso(raw.value, column.options.withTime) : raw.kind === 'date' ? this.serialToIso(raw.serial, column.options.withTime) : this.normalizeIsoDate(raw.text, column.options.withTime);

      return iso ? { type: 'date', iso } : this.invalid(raw, 'Expected a valid ISO date or Excel date serial');
    }
    case 'checkbox': {
      if (raw.kind === 'boolean') return { type: 'checkbox', checked: raw.value };
      const normalized = text.trim().toLocaleLowerCase('en-US');

      if (normalized === 'true' || normalized === '1' || normalized === 'yes') return { type: 'checkbox', checked: true };
      if (normalized === 'false' || normalized === '0' || normalized === 'no') return { type: 'checkbox', checked: false };
      return this.invalid(raw, 'Expected TRUE or FALSE');
    }
    case 'files': {
      if (raw.kind !== 'text') return this.invalid(raw, 'Expected Sulla Files paths separated by commas or newlines');
      const paths = this.parsePaths(raw.text);

      return paths && paths.every(path => this.isFilesPath(path)) ? { type: 'files', paths } : this.invalid(raw, 'Expected valid Sulla Files paths');
    }
    case 'rollup': {
      if (raw.kind === 'number') return { type: 'rollup', value: raw.value };
      if (raw.kind === 'text') return { type: 'rollup', value: raw.text };
      return this.invalid(raw, 'Expected a computed rollup value');
    }
    case 'link':
      return this.invalid(raw, 'Link values are stored in workbook metadata');
    }
  }

  write(column: SheetDbColumn, input: unknown): SheetDbWriteValue {
    if (column.readOnly) return this.refuse('Formula-backed columns are read-only');
    if (column.type === 'link' && this.emptyLinkInput(input)) {
      return { ok: true, typed: { type: 'empty' }, cell: { kind: 'empty' } };
    }
    if (input === null || input === undefined || input === '' || (this.isRecord(input) && input.type === 'empty')) {
      return { ok: true, typed: { type: 'empty' }, cell: { kind: 'empty' } };
    }
    const typed = this.isRecord(input) ? input : null;
    const value = typed && typed.type === column.type ? this.typedPayload(column.type, typed) : input;

    switch (column.type) {
    case 'text':
      return typeof value === 'string' ? { ok: true, typed: { type: 'text', text: value }, cell: { kind: 'text', text: value } } : this.refuse('Text columns require a string');
    case 'person':
      return typeof value === 'string' && value.trim() ? { ok: true, typed: { type: 'person', text: value }, cell: { kind: 'text', text: value } } : this.refuse('Person columns require a person or agent name');
    case 'url':
      return typeof value === 'string' && this.isUrl(value) ? { ok: true, typed: { type: 'url', text: value }, cell: { kind: 'text', text: value } } : this.refuse('URL columns require an http or https URL');
    case 'contact':
      return typeof value === 'string' && this.isContact(value, column.options.contactKind ?? 'either')
        ? { ok: true, typed: { type: 'contact', text: value }, cell: { kind: 'text', text: value } } : this.refuse('Contact columns require a valid phone number or email address');
    case 'number':
    case 'currency': {
      const parsed = typeof value === 'number' ? value : typeof value === 'string' ? this.parseNumber(value) : null;

      return parsed !== null && Number.isFinite(parsed)
        ? { ok: true, typed: { type: column.type, value: parsed }, cell: { kind: 'number', value: parsed, raw: String(parsed) } }
        : this.refuse(`Expected a valid ${ column.type } amount`);
    }
    case 'status': {
      const label = typeof value === 'string' ? value.trim() : '';
      const option = (column.options.statusOptions ?? []).find(item => item.label.toLocaleLowerCase('en-US') === label.toLocaleLowerCase('en-US') || item.id === label);

      return option ? { ok: true, typed: { type: 'status', optionId: option.id, label: option.label }, cell: { kind: 'text', text: option.label } }
        : this.refuse('Value does not match a configured status option');
    }
    case 'date': {
      const iso = typeof value === 'number' ? this.serialToIso(value, column.options.withTime) : typeof value === 'string' ? this.normalizeIsoDate(value, column.options.withTime) : null;
      const serial = iso ? this.isoToSerial(iso) : null;

      return iso && serial !== null ? { ok: true, typed: { type: 'date', iso }, cell: { kind: 'date', serial, raw: String(serial) } }
        : this.refuse('Date columns require a valid ISO date or Excel date serial');
    }
    case 'checkbox': {
      const checked = typeof value === 'boolean' ? value : typeof value === 'string' && /^(?:true|1|yes)$/i.test(value.trim()) ? true
        : typeof value === 'string' && /^(?:false|0|no)$/i.test(value.trim()) ? false : null;

      return checked !== null ? { ok: true, typed: { type: 'checkbox', checked }, cell: { kind: 'boolean', value: checked } } : this.refuse('Checkbox columns require TRUE or FALSE');
    }
    case 'files': {
      const paths = Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[]
        : typeof value === 'string' ? this.parsePaths(value) : null;

      return paths && paths.every(path => this.isFilesPath(path))
        ? { ok: true, typed: { type: 'files', paths }, cell: paths.length ? { kind: 'text', text: paths.join('\n') } : { kind: 'empty' } }
        : this.refuse('Files columns require valid Sulla Files paths');
    }
    case 'rollup':
      return this.refuse('Rollup columns are computed and cannot be written directly');
    case 'link':
      return this.refuse('Link columns must be changed with set-links');
    }
  }

  rollupCell(value: number | string | null): CellValue {
    if (value === null) return { kind: 'empty' };

    return typeof value === 'number' ? { kind: 'number', value, raw: String(value) } : { kind: 'text', text: value };
  }

  numberFormat(column: SheetDbColumn): SpreadsheetStylePatch | null {
    if (column.type === 'date') return { numberFormat: column.options.withTime ? 'yyyy-mm-dd hh:mm' : 'yyyy-mm-dd' };
    if (column.type === 'number') return { numberFormat: `#,##0${ column.options.decimals ? `.${ '0'.repeat(Math.min(10, Math.max(0, column.options.decimals))) }` : '' }` };
    if (column.type === 'currency') {
      const symbols: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', CAD: 'CA$', AUD: 'A$' };
      const currency = (column.options.currency ?? 'USD').toUpperCase();
      const symbol = symbols[currency] ?? `"${ currency } "`;
      const decimals = currency === 'JPY' ? 0 : Math.min(10, Math.max(0, column.options.decimals ?? 2));

      return { numberFormat: `${ symbol }#,##0${ decimals ? `.${ '0'.repeat(decimals) }` : '' }` };
    }

    return null;
  }

  compare(left: SheetDbCellValue, right: SheetDbCellValue): number {
    const leftValue = this.sortKey(left);
    const rightValue = this.sortKey(right);

    if (leftValue === rightValue) return 0;
    if (leftValue === null) return 1;
    if (rightValue === null) return -1;
    if (typeof leftValue === 'number' && typeof rightValue === 'number') return leftValue - rightValue;
    return String(leftValue).localeCompare(String(rightValue), 'en-US', { numeric: true, sensitivity: 'base' });
  }

  matches(column: SheetDbColumn, cell: SheetDbCellValue, op: string, value?: string | number | boolean | string[]): boolean {
    const empty = cell.type === 'empty' || (cell.type === 'rollup' && cell.value === null);
    if (op === 'empty') return empty;
    if (op === 'not-empty') return !empty;
    if (op === 'checked') return cell.type === 'checkbox' && cell.checked;
    if (op === 'unchecked') return cell.type === 'checkbox' && !cell.checked;
    if (empty) return false;
    const candidates = this.filterKeys(cell);

    if (op === 'is' || op === 'is-not') {
      const expected = Array.isArray(value) ? value.map(item => this.filterValue(column, item)) : [this.filterValue(column, value)];
      const same = expected.some(candidate => {
        if (cell.type === 'checkbox' && candidate.type === 'checkbox') return cell.checked === candidate.checked;
        if ((cell.type === 'number' || cell.type === 'currency') && (candidate.type === 'number' || candidate.type === 'currency')) return cell.value === candidate.value;
        if (cell.type === 'date' && candidate.type === 'date') return cell.iso === candidate.iso;
        const expectedKeys = this.filterKeys(candidate).map(item => item.toLocaleLowerCase('en-US'));

        return candidates.some(item => expectedKeys.includes(item.toLocaleLowerCase('en-US')));
      });

      return op === 'is' ? same : !same;
    }
    if (op === 'contains') {
      const needle = String(value ?? '').toLocaleLowerCase('en-US');

      return candidates.some(candidate => candidate.toLocaleLowerCase('en-US').includes(needle));
    }
    if (op === 'before' || op === 'after') {
      const comparison = this.compare(cell, this.filterValue(column, value));

      return op === 'before' ? comparison < 0 : comparison > 0;
    }
    if (op === 'between') {
      if (!Array.isArray(value) || value.length < 2) return false;
      return this.compare(cell, this.filterValue(column, value[0])) >= 0 && this.compare(cell, this.filterValue(column, value[1])) <= 0;
    }

    return false;
  }

  private invalid(raw: CellValue, reason: string): SheetDbCellValue {
    return { type: 'invalid', raw, reason };
  }

  private refuse(reason: string): SheetDbWriteValue {
    return { ok: false, reason };
  }

  private typedPayload(type: SheetDbColumn['type'], input: Record<string, unknown>): unknown {
    if (type === 'status') return input.label ?? input.optionId ?? '';
    if (type === 'number' || type === 'currency') return input.value;
    if (type === 'date') return input.iso;
    if (type === 'checkbox') return input.checked;
    if (type === 'files') return input.paths;
    if (type === 'rollup') return input.value;
    if (type === 'link') return input.rowIds;
    return input.text;
  }

  private parseNumber(text: string): number | null {
    const normalized = text.trim().replace(/[,$€£¥\s]/g, '');

    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)) return null;
    const value = Number(normalized);

    return Number.isFinite(value) ? value : null;
  }

  private scalarText(value:CellValue):string {
    if (value.kind === 'text') return value.text;
    if (value.kind === 'number') return value.raw ?? String(value.value);
    if (value.kind === 'date') return value.raw ?? String(value.serial);
    if (value.kind === 'boolean') return value.value ? 'TRUE' : 'FALSE';
    return '';
  }

  private isUrl(value: string): boolean {
    try {
      const parsed = new URL(value.trim());

      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !!parsed.hostname;
    }
    catch { return false; }
  }

  private isEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
  }

  private isPhone(value: string): boolean {
    const trimmed = value.trim();

    return /^[+()\d.\-\s]+$/.test(trimmed) && (trimmed.match(/\d/g)?.length ?? 0) >= 7;
  }

  private isContact(value: string, kind: 'phone' | 'email' | 'either'): boolean {
    return kind === 'phone' ? this.isPhone(value) : kind === 'email' ? this.isEmail(value) : this.isEmail(value) || this.isPhone(value);
  }

  private parsePaths(text: string): string[] {
    const values = text.split(/[\n,]/).map(path => path.trim()).filter(Boolean);

    return values;
  }

  private isFilesPath(path: string): boolean {
    return path.length > 0 && path === path.trim() && !/[\u0000-\u001f]/.test(path)
      && !/^[a-z][a-z0-9+.-]*:/i.test(path) && !path.split('/').includes('..');
  }

  private normalizeIsoDate(input: string, withTime = false): string | null {
    const text = input.trim();
    const pattern = withTime ? /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:?\d{2})?)?$/ : /^(\d{4}-\d{2}-\d{2})$/;
    const match = pattern.exec(text);

    if (!match) return null;
    const date = new Date(`${ match[1] }T00:00:00.000Z`);

    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== match[1]) return null;
    if (!withTime || !match[2]) return match[1];
    const timeZone = match[3] ?? 'Z';
    const normalizedZone = timeZone === 'Z' ? 'Z' : timeZone.includes(':') ? timeZone : `${ timeZone.slice(0, 3) }:${ timeZone.slice(3) }`;
    const parsed = new Date(`${ match[1] }T${ match[2] }${ normalizedZone }`);

    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  }

  private isoToSerial(iso: string): number | null {
    const parsed = Date.parse(iso);

    if (!Number.isFinite(parsed)) return null;
    return parsed / 86_400_000 + 25569;
  }

  private serialToIso(serial: number, withTime = false): string | null {
    if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return null;
    const date = new Date(Math.round((serial - 25569) * 86_400_000));

    if (!Number.isFinite(date.getTime())) return null;
    return withTime ? date.toISOString() : date.toISOString().slice(0, 10);
  }

  private sortKey(value: SheetDbCellValue): number | string | null {
    switch (value.type) {
    case 'empty': return null;
    case 'invalid': return value.reason;
    case 'text': case 'url': case 'contact': case 'person': return value.text;
    case 'number': case 'currency': return value.value;
    case 'status': return value.label;
    case 'date': return value.iso;
    case 'checkbox': return value.checked ? 1 : 0;
    case 'link': return value.labels.join(', ');
    case 'rollup': return value.value;
    case 'files': return value.paths.join(', ');
    }
  }

  private filterKeys(value: SheetDbCellValue): string[] {
    if (value.type === 'status') return [value.label, value.optionId];
    if (value.type === 'link') return [...value.labels, ...value.rowIds];
    if (value.type === 'files') return value.paths;
    const key = this.sortKey(value);

    return key === null ? [] : [String(key)];
  }

  private filterValue(column: SheetDbColumn, value: string | number | boolean | string[] | undefined): SheetDbCellValue {
    const input = Array.isArray(value) ? value[0] : value;

    if (column.type === 'rollup') return { type: 'rollup', value: typeof input === 'number' ? input : input === undefined ? null : String(input) };
    if (column.type === 'link') return { type: 'link', rowIds: [], labels: input === undefined ? [] : [String(input)] };
    const written = this.write(column, input);

    return written.ok ? written.typed : { type: 'empty' };
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private emptyLinkInput(value:unknown):boolean {
    if (Array.isArray(value)) return value.every(item => typeof item === 'string' && !item.trim());
    if (!this.isRecord(value) || value.type !== 'link' || !Array.isArray(value.rowIds)) return false;
    return value.rowIds.every(item => typeof item === 'string' && !item.trim());
  }
}
