// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { CsvSpreadsheetDocument } from '../../../../../shared/spreadsheet/csv/CsvSpreadsheetDocument';
import { SpreadsheetTextValuePolicy } from '../../../../../shared/spreadsheet/SpreadsheetTextValuePolicy';

// Story: Jonathon can open CSV numbers without corrupting codes or unsafe-size identifiers.
// Asked: 2027-01-01 · Source: PR #5116 and PR #5117 (R2-04).
// Catches: numeric strings becoming lossy numbers, while ordinary decimal values stay usable as numbers.
it('R2-04 types safe decimals and preserves leading-zero and unsafe integers as text', () => {
  const csv = new TextEncoder().encode('Code,Qty,Rate,Long\n00123,3,0.5,9007199254740993\nItem,0,2.00,42\n');
  const document = new CsvSpreadsheetDocument(csv, 'numbers.csv');
  const cell = (row:number, col:number) => document.readCell('csv', { row, col }).value;
  expect(cell(1, 0)).toEqual({ kind:'text', text:'00123' });
  expect(cell(1, 1)).toMatchObject({ kind:'number', value:3, raw:'3' });
  expect(cell(1, 2)).toMatchObject({ kind:'number', value:0.5, raw:'0.5' });
  expect(cell(1, 3)).toEqual({ kind:'text', text:'9007199254740993' });
  expect(cell(2, 0)).toEqual({ kind:'text', text:'Item' });
  expect(cell(2, 1)).toMatchObject({ kind:'number', value:0, raw:'0' });
  expect(cell(2, 2)).toMatchObject({ kind:'number', value:2, raw:'2.00' });
});

// Story: Jonathon can save an untouched CSV byte-for-byte and edit one cell without rewriting neighboring fields.
// Asked: 2027-01-01 · Source: PR #5116 (R2-04).
// Catches: a no-op save or unrelated field rewrite changing source bytes such as 1.50.
it('R2-04 returns original bytes untouched and preserves untouched lexical fields after an edit', () => {
  const before = new TextEncoder().encode('Name,Amount\r\nA,1.50\r\nB,2\r\n');
  const document = new CsvSpreadsheetDocument(before, 'amounts.csv');
  const unchanged = document.save();
  expect(unchanged).toMatchObject({ ok:true, unchanged:true });
  if (unchanged.ok) expect(unchanged.bytes).toEqual(before);
  expect(document.apply([{ op:'set-cell', sheetId:'csv', address:{ row:2, col:0 }, input:'Edited' }])).toEqual([]);
  const saved = document.save();
  expect(saved.ok).toBe(true);
  if (saved.ok) {
    expect(new TextDecoder().decode(saved.bytes)).toBe('Name,Amount\r\nA,1.50\r\nEdited,2\r\n');
  }
});

// Story: Jonathon's ordinary text stays ordinary text in the formula bar, while numeric-like and formula-like text stays explicit.
// Asked: 2027-01-01 · Source: PR #5116 (R2-17).
// Catches: every text value receiving an unnecessary leading apostrophe or unsafe formula interpretation.
it('R2-17 quotes only numeric-like and formula-like text', () => {
  const policy = new SpreadsheetTextValuePolicy();
  expect(policy.needsQuotePrefix('Item')).toBe(false);
  expect(policy.needsQuotePrefix('00123')).toBe(true);
  expect(policy.needsQuotePrefix('=A1')).toBe(true);
});

// Story: Jonathon's CSV importer keeps fixed-precision decimals as numbers with their display format.
// Asked: 2027-01-01 · Source: approved PR #5124 behavior.
// Catches: lexical decimal strings such as 10.00 losing numeric usability or their precision format.
it('types 10.00 as a number with a 0.00 format and types 746.07 as a number', () => {
  const document = new CsvSpreadsheetDocument(new TextEncoder().encode('Fixed,Rate\n10.00,746.07\n'), 'precision.csv');
  expect(document.readCell('csv', { row:1, col:0 }).value).toMatchObject({ kind:'number', value:10, raw:'10.00' });
  expect(document.readCell('csv', { row:1, col:0 }).style?.numberFormat).toBe('0.00');
  expect(document.readCell('csv', { row:1, col:1 }).value).toMatchObject({ kind:'number', value:746.07, raw:'746.07' });
});
