// SPDX-License-Identifier: GPL-2.0-or-later
/**
 * Story: Jonathon can chart a range as bar, line or pie so that it shows the data, follows edits
 * and opens in Excel.
 * Asked: 2026-12-30 · Source: Feature Brief B (B7)
 * Catches: a chart that writes a damaged workbook, is lost on reopen, or keeps showing old values
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { CodecLocator } from '../../Support/Spreadsheets/CodecLocator';
import { OoxmlPackageComparator } from '../../Support/Spreadsheets/OoxmlPackageComparator';

import { SpreadsheetChartModelBuilder } from '@pkg/shared/spreadsheet/SpreadsheetChartModelBuilder';

// @ts-ignore -- import.meta.glob is provided by Vitest
const codecs = new CodecLocator(import.meta.glob('../../../../shared/spreadsheet/ooxml/**/!(*.spec|*.d).ts', { eager: true }));
const comparator = new OoxmlPackageComparator();
const before = () => readFileSync(path.join(__dirname, 'fixtures', 'xlsx', 'edge-cases.generated.xlsx'));
const open = (bytes: Uint8Array) => codecs.open('xlsx', bytes, 'fixture.xlsx');
/** Header row plus three Item/Qty rows of the Data sheet. */
const range = { start: { row: 0, col: 0 }, end: { row: 3, col: 1 } };

describe.each(['bar', 'line', 'pie'] as const)('%s chart', (type) => {
  const added = () => {
    const document = open(before());
    const sheetId = document.sheets.find(sheet => sheet.name === 'Data')!.id;
    const chart = new SpreadsheetChartModelBuilder(document).fromRange(sheetId, range, type);

    expect(document.apply([{ op: 'add-chart', sheetId, chart }])).toEqual([]);

    return { sheetId, bytes: codecs.saved(document) };
  };

  it('is written as a chart of that type over the chosen cells', () => {
    const { bytes } = added();
    const parts = comparator.parts(bytes);
    const name = [...parts.keys()].find(part => /^xl\/charts\/chart\d+\.xml$/.test(part))!;
    const xml = parts.get(name)!.toString('utf8');
    const plot = new RegExp(`<c:${ type }Chart>.*</c:${ type }Chart>`, 's').exec(xml)?.[0];

    // A series with its categories and values, or Excel has nothing to draw.
    expect(plot).toMatch(/<c:ser>.*<c:cat>.*'Data'!\$A\$2:\$A\$4.*<c:val>.*'Data'!\$B\$2:\$B\$4.*<\/c:ser>/s);
    // No stray "<" from a damaged element.
    expect(xml).not.toMatch(/<\s*</);
    expect(parts.get('[Content_Types].xml')!.toString('utf8')).toContain('drawingml.chart+xml');
    expect(comparator.integrityProblems(bytes)).toEqual(comparator.integrityProblems(before()));
  });

  it('is still there after reopening and follows a changed value', () => {
    const { sheetId, bytes } = added();
    const document = open(bytes);
    const charts = document.charts ?? [];

    expect(charts.map(chart => chart.type)).toEqual([type]);
    expect(document.apply([{ op: 'set-cell', sheetId, address: { row: 1, col: 1 }, input: '99' }])).toEqual([]);
    const [view] = new SpreadsheetChartModelBuilder(document).viewModels(charts);

    expect(view.series[0].values).toEqual([99, 2, 3]);
  });
});
