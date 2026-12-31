// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetChartViewModel } from '@pkg/shared/spreadsheet/SpreadsheetChartModelBuilder';

/** Produces a small, safe SVG preview from the cells referenced by a native chart. */
export class SpreadsheetChartSvgRenderer {
  private static readonly WIDTH = 520;
  private static readonly HEIGHT = 230;
  private static readonly COLORS = ['var(--accent-primary)', '#0ea5e9', '#22c55e', '#f59e0b', '#8b5cf6', '#ef4444'];

  render(view: SpreadsheetChartViewModel): string {
    const series = view.series;
    const first = series[0];

    if (!first || !first.labels.length) return this.emptyMessage('Select cells with category labels and numeric values.');
    if (view.chart.type === 'pie') return this.pie(first);

    return view.chart.type === 'bar' ? this.bar(series) : this.line(series);
  }

  private bar(series: SpreadsheetChartViewModel['series']): string {
    const labels = series[0].labels;
    const values = series.flatMap(item => item.values);
    const scale = this.scale(values);
    const left = 42;
    const right = 12;
    const top = 12;
    const bottom = 34;
    const baseline = this.y(0, scale.min, scale.max, top, SpreadsheetChartSvgRenderer.HEIGHT - bottom);
    const slot = (SpreadsheetChartSvgRenderer.WIDTH - left - right) / labels.length;
    const groupWidth = slot * 0.76;
    const itemWidth = groupWidth / series.length;
    let marks = this.gridlines(scale, left, right, top, bottom);

    labels.forEach((label, index) => {
      series.forEach((item, seriesIndex) => {
        const value = item.values[index] ?? 0;
        const y = this.y(value, scale.min, scale.max, top, SpreadsheetChartSvgRenderer.HEIGHT - bottom);
        const x = left + index * slot + slot * 0.12 + seriesIndex * itemWidth;
        const width = Math.max(1, itemWidth * 0.84);

        marks += `<rect x="${ this.number(x) }" y="${ this.number(Math.min(y, baseline)) }" width="${ this.number(width) }" height="${ this.number(Math.max(1, Math.abs(baseline - y))) }" rx="3" fill="${ this.color(seriesIndex) }"/>`;
      });
      marks += this.categoryLabel(label, index, labels.length, left, right, bottom);
    });

    marks += this.legend(series);

    return this.wrap(marks);
  }

  private line(series: SpreadsheetChartViewModel['series']): string {
    const labels = series[0].labels;
    const values = series.flatMap(item => item.values);
    const scale = this.scale(values);
    const left = 42;
    const right = 12;
    const top = 12;
    const bottom = 34;
    const width = SpreadsheetChartSvgRenderer.WIDTH - left - right;
    let marks = this.gridlines(scale, left, right, top, bottom);

    series.forEach((item, seriesIndex) => {
      const points = item.values.slice(0, labels.length).map((value, index) => ({
        x: left + (labels.length <= 1 ? width / 2 : index * width / (labels.length - 1)),
        y: this.y(value, scale.min, scale.max, top, SpreadsheetChartSvgRenderer.HEIGHT - bottom),
      }));

      if (points.length) {
        marks += `<path d="M${ points.map(point => `${ this.number(point.x) },${ this.number(point.y) }`).join(' L') }" fill="none" stroke="${ this.color(seriesIndex) }" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`;
        points.forEach(point => { marks += `<circle cx="${ this.number(point.x) }" cy="${ this.number(point.y) }" r="3.5" fill="${ this.color(seriesIndex) }" stroke="var(--bg-page)" stroke-width="1.5"/>`; });
      }
    });
    labels.forEach((label, index) => marks += this.categoryLabel(label, index, labels.length, left, right, bottom));
    marks += this.legend(series);

    return this.wrap(marks);
  }

  private pie(series: SpreadsheetChartViewModel['series'][number]): string {
    const values = series.values.map(value => Math.max(0, value));
    const total = values.reduce((sum, value) => sum + value, 0);

    if (total <= 0) return this.emptyMessage('Pie charts need at least one positive value.');
    const centerX = 144;
    const centerY = 116;
    const radius = 90;
    let angle = -Math.PI / 2;
    let marks = '';

    values.forEach((value, index) => {
      if (value <= 0) return;
      const next = angle + value / total * Math.PI * 2;
      const startX = centerX + radius * Math.cos(angle);
      const startY = centerY + radius * Math.sin(angle);
      const endX = centerX + radius * Math.cos(next);
      const endY = centerY + radius * Math.sin(next);
      const largeArc = next - angle > Math.PI ? 1 : 0;

      if (next - angle >= Math.PI * 1.999) marks += `<circle cx="${ centerX }" cy="${ centerY }" r="${ radius }" fill="${ this.color(index) }" stroke="var(--bg-page)" stroke-width="2"/>`;
      else marks += `<path d="M${ centerX } ${ centerY } L${ this.number(startX) } ${ this.number(startY) } A${ radius } ${ radius } 0 ${ largeArc } 1 ${ this.number(endX) } ${ this.number(endY) } Z" fill="${ this.color(index) }" stroke="var(--bg-page)" stroke-width="2"/>`;
      angle = next;
    });
    values.forEach((value, index) => {
      if (value <= 0) return;
      const y = 42 + index * 30;

      marks += `<rect x="286" y="${ y - 9 }" width="10" height="10" rx="2" fill="${ this.color(index) }"/><text x="304" y="${ y }" font-size="12" fill="var(--text-primary)">${ this.escape(series.labels[index] ?? `Category ${ index + 1 }`) }</text><text x="506" y="${ y }" text-anchor="end" font-size="12" fill="var(--text-secondary)">${ this.number(value) } · ${ this.number(value / total * 100) }%</text>`;
    });

    return this.wrap(marks);
  }

  private gridlines(scale: { min: number; max: number }, left: number, right: number, top: number, bottom: number): string {
    const plotBottom = SpreadsheetChartSvgRenderer.HEIGHT - bottom;
    let output = '';

    for (let index = 0; index <= 4; index++) {
      const value = scale.max - (scale.max - scale.min) * index / 4;
      const y = top + (plotBottom - top) * index / 4;

      output += `<line x1="${ left }" x2="${ SpreadsheetChartSvgRenderer.WIDTH - right }" y1="${ this.number(y) }" y2="${ this.number(y) }" stroke="var(--border-default)" stroke-width="1"/><text x="${ left - 8 }" y="${ this.number(y + 4) }" text-anchor="end" font-size="10" fill="var(--text-secondary)">${ this.compact(value) }</text>`;
    }

    return output;
  }

  private categoryLabel(label: string, index: number, count: number, left: number, right: number, bottom: number): string {
    const stride = Math.max(1, Math.ceil(count / 10));

    if (index % stride !== 0 && index !== count - 1) return '';
    const x = left + (count <= 1 ? (SpreadsheetChartSvgRenderer.WIDTH - left - right) / 2 : index * (SpreadsheetChartSvgRenderer.WIDTH - left - right) / (count - 1));

    return `<text x="${ this.number(x) }" y="${ SpreadsheetChartSvgRenderer.HEIGHT - bottom + 18 }" text-anchor="middle" font-size="10" fill="var(--text-secondary)">${ this.escape(label.slice(0, 18)) }</text>`;
  }

  private legend(series: SpreadsheetChartViewModel['series']): string {
    if (series.length < 2) return '';
    let output = '';

    series.slice(0, 6).forEach((item, index) => {
      const x = 42 + index * 82;

      output += `<rect x="${ x }" y="208" width="8" height="8" rx="2" fill="${ this.color(index) }"/><text x="${ x + 12 }" y="216" font-size="10" fill="var(--text-secondary)">${ this.escape(item.name.slice(0, 10)) }</text>`;
    });

    return output;
  }

  private emptyMessage(message: string): string {
    return this.wrap(`<text x="260" y="116" text-anchor="middle" font-size="13" fill="var(--text-secondary)">${ this.escape(message) }</text>`);
  }

  private wrap(content: string): string {
    return `<svg viewBox="0 0 ${ SpreadsheetChartSvgRenderer.WIDTH } ${ SpreadsheetChartSvgRenderer.HEIGHT }" role="img" aria-label="Spreadsheet chart">${ content }</svg>`;
  }

  private scale(values: readonly number[]): { min: number; max: number } {
    let min = Math.min(0, ...values);
    let max = Math.max(1, ...values);

    if (min === max) max = min + 1;
    return { min, max };
  }

  private y(value: number, min: number, max: number, top: number, bottom: number): number {
    return bottom - ((value - min) / (max - min)) * (bottom - top);
  }

  private color(index: number): string {
    return SpreadsheetChartSvgRenderer.COLORS[index % SpreadsheetChartSvgRenderer.COLORS.length];
  }

  private compact(value: number): string {
    if (Math.abs(value) >= 1_000_000) return `${ this.number(value / 1_000_000) }M`;
    if (Math.abs(value) >= 1_000) return `${ this.number(value / 1_000) }k`;

    return this.number(value);
  }

  private number(value: number): string {
    return Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '0';
  }

  private escape(value: string): string {
    return value.replace(/[&<>"']/g, character => {
      if (character === '&') return '&amp;';
      if (character === '<') return '&lt;';
      if (character === '>') return '&gt;';
      if (character === '"') return '&quot;';

      return '&apos;';
    });
  }
}
