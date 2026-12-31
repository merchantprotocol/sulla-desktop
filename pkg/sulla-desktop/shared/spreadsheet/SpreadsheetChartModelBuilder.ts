// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  CellAddress, CellRange, CellValue, SpreadsheetChart, SpreadsheetChartSeries, SpreadsheetChartSpec,
  SpreadsheetDocument,
} from './SpreadsheetContracts';

export type SpreadsheetChartType = SpreadsheetChart['type'];

export interface SpreadsheetChartSeriesView {
  name: string;
  labels: string[];
  values: number[];
}

export interface SpreadsheetChartViewModel {
  chart: SpreadsheetChart;
  series: SpreadsheetChartSeriesView[];
}

/** Builds range-backed chart contracts and the current display values from document cells. */
export class SpreadsheetChartModelBuilder {
  constructor(private readonly document: SpreadsheetDocument) {}

  fromRange(sheetId: string, dataRange: CellRange, type: SpreadsheetChartType, title = ''): SpreadsheetChartSpec {
    if (!this.validRange(dataRange)) throw new Error('Select a valid rectangular data range before creating a chart.');
    const rowCount = dataRange.end.row - dataRange.start.row + 1;
    const columnCount = dataRange.end.col - dataRange.start.col + 1;

    if (rowCount < 2 || columnCount < 2) throw new Error('A chart needs a header row, category labels, and at least one value column.');
    if (rowCount * columnCount > 250_000) throw new Error('The chart range exceeds the safe 250,000-cell limit.');
    const categoryRange: CellRange = {
      start: { row: dataRange.start.row + 1, col: dataRange.start.col },
      end: { row: dataRange.end.row, col: dataRange.start.col },
    };
    const series: SpreadsheetChartSeries[] = [];

    for (let col = dataRange.start.col + 1; col <= dataRange.end.col; col++) {
      const titleAddress = { row: dataRange.start.row, col };
      const valueRange: CellRange = {
        start: { row: dataRange.start.row + 1, col },
        end: { row: dataRange.end.row, col },
      };

      series.push({
        name: this.cellLabel(this.document.readCell(sheetId, titleAddress)) || `Series ${ col - dataRange.start.col }`,
        sheetId,
        categoryRange,
        valueRange,
        titleRange: { start: titleAddress, end: titleAddress },
      });
    }
    const selectedSeries = type === 'pie' ? series.slice(0, 1) : series;
    const heading = this.cellLabel(this.document.readCell(sheetId, { row: dataRange.start.row, col: dataRange.start.col }));
    const defaultTitle = selectedSeries.length === 1
      ? `${ selectedSeries[0]?.name ?? 'Series 1' }${ heading ? ` by ${ heading }` : '' }`
      : `${ selectedSeries.map(item => item.name).join(', ') }${ heading ? ` by ${ heading }` : '' }`;

    return {
      type,
      dataRange: this.copyRange(dataRange),
      title: title.trim() || defaultTitle || 'Chart',
      anchor: { row: Math.min(dataRange.start.row + 1, 1_048_575), col: Math.min(dataRange.start.col + 2, 16_383) },
      series: selectedSeries,
    };
  }

  viewModels(charts: readonly SpreadsheetChart[]): SpreadsheetChartViewModel[] {
    return charts.map(chart => ({
      chart,
      series: chart.series.map(item => this.seriesView(item)),
    }));
  }

  private seriesView(series: SpreadsheetChartSeries): SpreadsheetChartSeriesView {
    const labels = this.readVector(series.sheetId, series.categoryRange, false);
    const values = this.readVector(series.sheetId, series.valueRange, true);

    return { name: series.name || 'Series', labels: labels.map(value => String(value)), values };
  }

  private readVector(sheetId: string, range: CellRange, numeric: false): string[];
  private readVector(sheetId: string, range: CellRange, numeric: true): number[];
  private readVector(sheetId: string, range: CellRange, numeric: boolean): Array<string | number> {
    const count = Math.max(range.end.row - range.start.row + 1, range.end.col - range.start.col + 1);
    const boundedRange: CellRange = range.start.row === range.end.row
      ? { start: { ...range.start }, end: { row: range.end.row, col: Math.min(range.end.col, range.start.col + 499) } }
      : { start: { ...range.start }, end: { row: Math.min(range.end.row, range.start.row + 499), col: range.end.col } };
    const rows = this.document.readRange(sheetId, boundedRange);
    const values = rows.flatMap(row => row.map(cell => numeric ? this.numericValue(cell.value) : this.cellLabel(cell)));

    return values.slice(0, Math.min(count, 500));
  }

  private numericValue(value: CellValue): number {
    if (value.kind === 'number') return Number(value.value) || 0;
    if (value.kind === 'date') return Number(value.serial) || 0;
    if (value.kind === 'text') {
      const parsed = Number(value.text);

      return Number.isFinite(parsed) ? parsed : 0;
    }

    return 0;
  }

  private cellLabel(cell: ReturnType<SpreadsheetDocument['readCell']>): string {
    const value = cell.value;

    if (value.kind === 'text') return value.text;
    if (value.kind === 'number') return value.raw ?? String(value.value);
    if (value.kind === 'boolean') return value.value ? 'TRUE' : 'FALSE';
    if (value.kind === 'date') return value.raw ?? String(value.serial);
    if (value.kind === 'error') return value.code;

    return '';
  }

  private validRange(range: CellRange): boolean {
    const valid = (address: CellAddress): boolean => Number.isInteger(address.row) && Number.isInteger(address.col)
      && address.row >= 0 && address.row < 1_048_576 && address.col >= 0 && address.col < 16_384;

    return !!range && valid(range.start) && valid(range.end)
      && range.start.row <= range.end.row && range.start.col <= range.end.col;
  }

  private copyRange(range: CellRange): CellRange {
    return { start: { ...range.start }, end: { ...range.end } };
  }
}
