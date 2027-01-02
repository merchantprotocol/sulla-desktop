// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbColumn, SheetDbOperation, SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import { SullaFileBookmarkLink } from '@pkg/shared/sullaFileBookmark';
import { SheetDatabaseDecimalInputParser } from '../database/editors/SheetDatabaseDecimalInputParser';

import type { SheetViewOperationRunner } from './SheetViewRegistry';

export type SheetFormDraftValue = string | boolean | string[];

export interface SheetFormSubmitResult {
  ok:boolean;
  errors:Readonly<Record<string, string>>;
}

export interface SheetFormRequestIdSource { next():string }

export class SheetFormRequestIdGenerator implements SheetFormRequestIdSource {
  private sequence = 0;

  next():string {
    this.sequence += 1;
    if (globalThis.crypto?.randomUUID) return `form-${globalThis.crypto.randomUUID()}`;
    return `form-${Date.now().toString(36)}-${this.sequence.toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  }
}

/** Validates typed form drafts and issues exactly one idempotent add-row per accepted response. */
export class SheetFormController {
  private submitted = false;
  private readonly decimalInputParser = new SheetDatabaseDecimalInputParser();

  constructor(
    private readonly databaseSource:SheetDatabase | (() => SheetDatabase),
    private readonly sheetId:string,
    private readonly run:SheetViewOperationRunner,
    private readonly requestIds:SheetFormRequestIdSource = new SheetFormRequestIdGenerator(),
  ) {}

  connectedPage():SheetDbPageGrant | undefined {
    const pages = this.database.schema().pages.filter(grant => grant.sheetId === this.sheetId && Boolean(grant.pageFileId.trim() && grant.pagePath.trim()));
    return pages.find(grant => grant.access === 'read-add') ?? pages[0];
  }

  pageReference(grant = this.connectedPage()):string | undefined {
    if (!grant) return undefined;
    try {
      return SullaFileBookmarkLink.build({ id:grant.pageFileId, path:grant.pagePath });
    }
    catch {
      return undefined;
    }
  }

  fieldControlLabel(column:SheetDbColumn):string {
    if (column.type === 'person') return 'Enter a name; check Agent for an agent';
    if (column.type === 'files') return 'One Sulla Files path per line';
    if (column.type === 'date') return column.options.withTime ? 'Date and time' : 'Date';
    if (column.type === 'status') return 'Choose a status';
    if (column.type === 'checkbox') return 'Yes or no';
    if (column.type === 'link') return column.options.allowMultiple ? 'Choose linked records' : 'Choose a linked record';
    if (column.type === 'rollup') return 'Calculated from linked rows';
    if (column.type === 'currency') return `Amount · ${column.options.currency || 'USD'}`;
    if (column.type === 'number') return 'Number';
    if (column.type === 'url') return 'Web link';
    if (column.type === 'contact') return 'Contact field';
    return 'Text field';
  }

  submit(columns:readonly SheetDbColumn[], drafts:Readonly<Record<string, SheetFormDraftValue>>):SheetFormSubmitResult {
    if (this.submitted) return { ok:false, errors:{ _form:'This response was already added. Choose “Add another” before submitting again.' } };
    const database = this.database;
    const errors:Record<string, string> = {};
    const values:Record<string, unknown> = {};
    for (const column of columns) {
      const raw = drafts[column.id];
      const value = typeof raw === 'string' ? raw.trim() : raw;
      if (column.type === 'rollup') continue;
      if (value === '' || value === undefined || (Array.isArray(value) && value.length === 0)) {
        values[column.id] = null;
        continue;
      }
      if (column.type === 'text' || column.type === 'person') values[column.id] = value;
      else if (column.type === 'url') {
        if (typeof value !== 'string' || !this.validUrl(value)) errors[column.id] = 'Enter a valid web link beginning with http:// or https://.';
        else values[column.id] = value;
      }
      else if (column.type === 'contact') {
        if (typeof value !== 'string' || !this.validContact(value, column.options.contactKind ?? 'either')) errors[column.id] = 'Enter a valid phone number or email address.';
        else values[column.id] = value;
      }
      else if (column.type === 'number' || column.type === 'currency') {
        const number = typeof value === 'string' ? this.parseNumericValue(value) : Number.NaN;
        if (!Number.isFinite(number)) errors[column.id] = 'Enter a valid number.';
        else values[column.id] = number;
      }
      else if (column.type === 'date') {
        const date = typeof value === 'string' ? (column.options.withTime ? new Date(value) : new Date(`${value}T00:00:00.000Z`)) : new Date(Number.NaN);
        if (Number.isNaN(date.getTime())) errors[column.id] = 'Choose a valid date.';
        else values[column.id] = column.options.withTime ? date.toISOString() : value;
      }
      else if (column.type === 'status') {
        const option = column.options.statusOptions?.find(candidate => candidate.id === value);
        if (!option) errors[column.id] = 'Choose one of the listed statuses.';
        else values[column.id] = option.id;
      }
      else if (column.type === 'checkbox') values[column.id] = value === true;
      else if (column.type === 'link') {
        const rowIds = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
        const targetSheetId = column.options.linkTargetSheetId;
        if (!targetSheetId || rowIds.some(rowId => !database.getRow(targetSheetId, rowId))) errors[column.id] = 'Choose an available linked row.';
        else values[column.id] = column.options.allowMultiple ? rowIds : rowIds[0];
      }
      else if (column.type === 'files') {
        values[column.id] = typeof value === 'string' ? value.split(/\r?\n/).map(path => path.trim()).filter(Boolean) : [];
      }
    }
    if (Object.keys(errors).length) return { ok:false, errors };
    const operation:SheetDbOperation = {
      op:'add-row',
      sheetId:this.sheetId,
      values,
      requestId:this.requestIds.next(),
    };
    if (!this.run([operation])) return { ok:false, errors:{ _form:'The row could not be added. Check the fields and try again.' } };
    this.submitted = true;
    return { ok:true, errors:{} };
  }

  reset():void { this.submitted = false; }

  private parseNumericValue(value:string):number {
    return this.decimalInputParser.parse(value) ?? Number.NaN;
  }

  private get database():SheetDatabase {
    return typeof this.databaseSource === 'function' ? this.databaseSource() : this.databaseSource;
  }

  private validUrl(value:string):boolean {
    try {
      return ['http:', 'https:'].includes(new URL(value).protocol);
    }
    catch {
      return false;
    }
  }

  private validContact(value:string, kind:'phone' | 'email' | 'either'):boolean {
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    const phone = value.replace(/[^+\d]/g, '').replace(/^\+/, '').length >= 7;
    return kind === 'email' ? email : kind === 'phone' ? phone : email || phone;
  }
}
