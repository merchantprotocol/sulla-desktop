// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PlaybookStyles } from './PlaybookStyles';

import type { NormalizedPlaybookSpec, PlaybookTheme } from './PlaybookSpecValidator';

export interface PlaybookRenderOptions {
  doc?:      boolean;
  appTheme?: boolean;
  noCss?:    boolean;
  theme?:    PlaybookTheme;
}

interface NumberFormatOptions {
  prefix?:   string;
  suffix?:   string;
  decimals?: number;
  compact?:  boolean;
}

type FormatSpec = string | NumberFormatOptions | undefined;

interface Scale {
  lo:    number;
  hi:    number;
  ticks: number[];
}

interface RenderSession {
  stamp: string;
  seq:   number;
}

/**
 * Pure TypeScript OOP port of the chat-dashboard-components `render.mjs` engine.
 * Converts a validated Playbook spec into Arc-style pure HTML+CSS markup with
 * byte-for-byte equivalent structure to `render.mjs --doc --app-theme`.
 */
export class PlaybookRenderer {
  private static readonly SERIES = [
    'var(--a-s1)', 'var(--a-s2)', 'var(--a-s3)', 'var(--a-s4)', 'var(--a-s5)', 'var(--a-s6)',
  ] as const;
  private static readonly ACCENT = 'var(--a-accent)';
  private static readonly PREV = 'var(--a-prev)';

  constructor(
    private readonly styles = new PlaybookStyles(),
    private readonly now: () => number = Date.now,
  ) {}

  render(spec: NormalizedPlaybookSpec, options: PlaybookRenderOptions = {}): string {
    const session: RenderSession = {
      stamp: (this.now() % 1e7).toString(36),
      seq:   0,
    };
    const doc = options.doc !== false;
    const appTheme = options.appTheme !== false;
    const includeCss = options.noCss !== true;
    const theme = options.theme ?? spec.theme;

    const css = includeCss ? `<style>${ this.styles.baseCss() }</style>` : '';
    const appThemeCss = appTheme && includeCss ? `<style>${ this.styles.appThemeCss() }</style>` : '';
    const body = spec.blocks.map(block => this.renderBlock(block, session)).join('');
    // <style> must NOT be the first node: DOMPurify hoists a leading <style> into <head> and drops it.
    let out = `<div class="sv-root">${ css }${ appThemeCss }<div class="sv"${ theme ? ` data-theme="${ this.esc(theme) }"` : '' }>${ body }</div></div>`;
    if (doc) out = `<html>${ out }</html>`;
    return `${ out }\n`;
  }

  private uid(session: RenderSession): string {
    const id = `sv${ session.stamp }${ session.seq.toString(36) }`;
    session.seq += 1;
    return id;
  }

  private esc(value: unknown): string {
    return String(value ?? '').replace(/[&<>"]/g, ch => {
      if (ch === '&') return '&amp;';
      if (ch === '<') return '&lt;';
      if (ch === '>') return '&gt;';
      return '&quot;';
    });
  }

  private rich(value: unknown): string {
    return this.esc(value).replace(/&lt;(\/?)(b|em|strong)&gt;/g, '<$1$2>');
  }

  private pct(value: number): string {
    return `${ +Math.max(-50, Math.min(150, value)).toFixed(2) }%`;
  }

  private clamp01(value: number): number {
    return Math.max(0, Math.min(100, value));
  }

  private preset(name: string): NumberFormatOptions {
    if (name === 'usd' || name === '$') return { prefix: '$' };
    if (name === 'usd2') return { prefix: '$', decimals: 2, compact: false };
    if (name === 'pct' || name === '%') return { suffix: '%', compact: false, decimals: 1 };
    if (name === 'full') return { compact: false };
    return {};
  }

  private trim0(value: string): string {
    return value.replace(/\.0+$/, '');
  }

  private fmt(value: unknown, format?: FormatSpec): string {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'string') return value;
    const numeric = Number(value);
    const { prefix = '', suffix = '', decimals, compact = true } = typeof format === 'string'
      ? this.preset(format)
      : (format ?? {});
    const abs = Math.abs(numeric);
    const sign = numeric < 0 ? '-' : '';
    let rendered: string;
    if (compact && abs >= 1e9) rendered = `${ this.trim0((abs / 1e9).toFixed(decimals ?? 1)) }B`;
    else if (compact && abs >= 1e6) rendered = `${ this.trim0((abs / 1e6).toFixed(decimals ?? 1)) }M`;
    else if (compact && abs >= 1e4) rendered = `${ this.trim0((abs / 1e3).toFixed(decimals ?? 1)) }K`;
    else {
      rendered = abs.toLocaleString('en-US', {
        maximumFractionDigits: decimals ?? (abs < 10 && abs % 1 ? 1 : 0),
        minimumFractionDigits: decimals ?? 0,
      });
    }
    return `${ sign }${ prefix }${ rendered }${ suffix }`;
  }

  private tickFmt(value: number, format?: FormatSpec): string {
    const resolved = typeof format === 'string' ? this.preset(format) : (format ?? {});
    return this.fmt(value, {
      prefix:   resolved.prefix,
      suffix:   resolved.suffix,
      compact:  true,
      decimals: Math.abs(value) < 10 && value % 1 ? 1 : 0,
    });
  }

  private niceScale(max: number, min = 0, ticks = 3): Scale {
    let hiRaw = max;
    if (!(hiRaw > min)) hiRaw = min + 1;
    const raw = (hiRaw - min) / ticks;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw) ?? mag * 10;
    const lo = Math.floor(min / step) * step;
    const hi = Math.ceil(hiRaw / step) * step;
    const out: number[] = [];
    for (let t = lo; t <= hi + step / 2; t += step) out.push(+t.toFixed(10));
    return { lo, hi, ticks: out };
  }

  private pickLabels(n: number, maxLabels = 6): number[] {
    if (n <= maxLabels) return [...Array(n).keys()];
    const step = Math.ceil((n - 1) / (maxLabels - 1));
    const idx: number[] = [];
    for (let i = 0; i < n; i += step) idx.push(i);
    if (n - 1 - idx[idx.length - 1] < step / 2 && idx.length > 1) idx.pop();
    if (idx[idx.length - 1] !== n - 1) idx.push(n - 1);
    return idx;
  }

  private edge(index: number, count: number): string {
    if (count > 3 && index < count * 0.22) return ' sv-l';
    if (count > 3 && index > count * 0.78) return ' sv-r';
    return '';
  }

  private deltaHtml(
    delta: unknown,
    options: { upIsGood?: boolean; period?: string; format?: FormatSpec } = {},
  ): string {
    if (delta === undefined || delta === null || delta === '') return '';
    const upIsGood = options.upIsGood !== false;
    const period = options.period ?? '';
    let raw = delta;
    if (typeof raw === 'string') raw = raw.replace(/^\s*[\u2212\u2013]/, '-');
    const num = typeof raw === 'number' ? raw : parseFloat(String(raw).replace(/[^0-9.+-]/g, ''));
    const dir = num > 0 ? 'up' : num < 0 ? 'down' : 'flat';
    const cls = dir === 'flat' ? 'sv-flat' : (dir === 'up') === upIsGood ? 'sv-up' : 'sv-down';
    const arrow = dir === 'up' ? '↗' : dir === 'down' ? '↘' : '→';
    const txt = typeof raw === 'string'
      ? raw.replace(/^[+-]/, '')
      : this.fmt(Math.abs(num), options.format ?? { suffix: '%', compact: false, decimals: 1 });
    return `<span class="sv-delta ${ cls }">${ arrow } ${ this.esc(txt) }${ period ? `<small>${ this.esc(period) }</small>` : '' }</span>`;
  }

  private head(block: Record<string, any>, right = ''): string {
    if (!block.title && !block.subtitle && !right) return '';
    return `<div class="sv-head"><div>${ block.title ? `<h2>${ this.esc(block.title) }</h2>` : '' }${ block.subtitle ? `<p>${ this.esc(block.subtitle) }</p>` : '' }</div>${ right }</div>`;
  }

  private card(block: Record<string, any>, body: string, cls = ''): string {
    return `<section class="sv-card${ cls }"${ block.span ? ` style="grid-column:span ${ +block.span }"` : '' }>${ this.head(block) }<div class="sv-body">${ body }</div></section>`;
  }

  private legend(items: Array<[string, string, string?]>): string {
    return `<div class="sv-legend">${ items.map(([name, color, kind]) => `<span><i class="sv-sw${ kind ? ` sv-${ kind }` : '' }" style="--c:${ color }"></i>${ this.esc(name) }</span>`).join('') }</div>`;
  }

  private tableView(x: unknown[], series: Array<{ name?: string; values: number[] }>, format?: FormatSpec): string {
    const rows = x.map((label, i) => `<tr><td>${ this.esc(label) }</td>${ series.map(s => `<td class="sv-ra">${ this.fmt(s.values[i], format) }</td>`).join('') }</tr>`).join('');
    return `<details class="sv-tv"><summary>View as table</summary><div class="sv-tw"><table class="sv-table"><thead><tr><th></th>${ series.map(s => `<th class="sv-ra">${ this.esc(s.name || 'Value') }</th>`).join('') }</tr></thead><tbody>${ rows }</tbody></table></div></details>`;
  }

  private axes(scale: Scale, format?: FormatSpec): { y: string; grid: string } {
    const span = scale.hi - scale.lo;
    const pos = (t: number) => this.pct(((t - scale.lo) / span) * 100);
    return {
      y:    `<div class="sv-y">${ scale.ticks.map(t => `<span style="bottom:${ pos(t) }">${ this.tickFmt(t, format) }</span>`).join('') }</div>`,
      grid: scale.ticks.map((t, i) => `<i class="sv-gl${ i === 0 ? ' sv-base' : '' }" style="bottom:${ pos(t) }"></i>`).join(''),
    };
  }

  private xAxis(x: unknown[], posFn: (index: number) => number, max = 6): string {
    return `<div class="sv-x">${ this.pickLabels(x.length, max).map((i, k, arr) => {
      const p = posFn(i);
      const cls = k === 0 && p < 10 ? 'sv-l' : k === arr.length - 1 && p > 90 ? 'sv-r' : '';
      return `<span class="${ cls }" style="left:${ this.pct(p) }">${ this.esc(x[i]) }</span>`;
    }).join('') }</div>`;
  }

  private bandPolygon(pts: Array<[number, number]>, height: number, half = 1): string {
    const width = 640;
    const px = pts.map(([x, y]): [number, number] => [(x / 100) * width, (y / 100) * height]);
    const n = px.length;
    const segN: Array<[number, number]> = [];
    for (let i = 0; i < n - 1; i += 1) {
      const dx = px[i + 1][0] - px[i][0];
      const dy = px[i + 1][1] - px[i][1];
      const length = Math.hypot(dx, dy) || 1;
      segN.push([dy / length, -dx / length]);
    }
    const off: Array<[number, number]> = px.map((_, i) => {
      const a = segN[i - 1] ?? segN[i];
      const b = segN[i] ?? segN[i - 1];
      if (!a || !b) return [0, -half];
      let mx = a[0] + b[0];
      let my = a[1] + b[1];
      const length = Math.hypot(mx, my) || 1;
      mx /= length;
      my /= length;
      const cos = mx * b[0] + my * b[1];
      const m = Math.min(half / Math.max(cos, 0.4), half * 2.5);
      return [mx * m, my * m];
    });
    const cx = (p: number, o: number) => {
      const r = +o.toFixed(1);
      return Math.abs(r) >= 0.4 ? `calc(${ this.pct(p) } ${ r < 0 ? '-' : '+' } ${ Math.abs(r) }px)` : this.pct(p);
    };
    const pt = (i: number, s: number) => `${ cx(pts[i][0], s * off[i][0]) } ${ this.pct(pts[i][1] + (s * off[i][1] / height) * 100) }`;
    const top = pts.map((_, i) => pt(i, 1));
    const bot = pts.map((_, i) => pt(n - 1 - i, -1));
    return `polygon(${ top.concat(bot).join(',') })`;
  }

  private lineBody(block: Record<string, any>, options: { bare?: boolean } = {}): string {
    const x: unknown[] = block.x;
    const series = (block.series as Array<Record<string, any>>).map((s, i) => ({
      ...s,
      name:   s.name as string | undefined,
      values: s.values as number[],
      c:      this.esc((s.color as string | undefined) || (block.series.length === 1 ? PlaybookRenderer.ACCENT : PlaybookRenderer.SERIES[i])),
    }));
    const prev = block.previous
      ? { name: String(block.previous.name || 'Previous period'), values: block.previous.values as number[], c: PlaybookRenderer.PREV }
      : null;
    const f = block.format as FormatSpec;
    const n = x.length;
    const h = +(block.height || 200);
    const all = [...series, ...(prev ? [prev] : [])].flatMap(s => s.values).filter(v => typeof v === 'number');
    const scale = this.niceScale(Math.max(...all), block.zero === false ? Math.min(...all) : Math.min(0, ...all), block.ticks || 3);
    const span = scale.hi - scale.lo;
    const X = (i: number) => (n === 1 ? 50 : (i / (n - 1)) * 100);
    const Y = (v: number) => (1 - (v - scale.lo) / span) * 100;
    const { y, grid } = this.axes(scale, f);
    const single = series.length === 1;

    const layer = (s: { values: number[]; c: string }, layerOpts: { fill?: boolean; dashed?: boolean; cls?: string }) => {
      const pts: Array<[number, number]> = s.values.map((v, i) => [X(i), Y(v)]);
      const area = layerOpts.fill
        ? `<div class="sv-fill" style="--c:${ s.c };clip-path:polygon(0% 100%,${ pts.map(([a, c]) => `${ this.pct(a) } ${ this.pct(c) }`).join(',') },100% 100%)"></div>`
        : '';
      return `<div class="sv-draw${ layerOpts.cls ?? '' }">${ area }<div class="sv-stroke${ layerOpts.dashed ? ' sv-dashed' : '' }" style="--c:${ s.c };clip-path:${ this.bandPolygon(pts, h, layerOpts.dashed ? 0.75 : 1) }"></div></div>`;
    };

    let marks = prev ? layer(prev, { dashed: true, cls: block.compareToggle ? ' sv-oncmp' : '' }) : '';
    series.forEach(s => { marks += layer(s, { fill: single && block.area !== false }); });

    const w = n === 1 ? 100 : 100 / (n - 1);
    let hover = '';
    for (let i = 0; i < n; i += 1) {
      const end = i === n - 1 ? ' class="sv-end"' : '';
      if (single) {
        const tip = `<s>${ this.esc(x[i]) }</s><b>${ this.fmt(series[0].values[i], f) }</b>${ prev ? `<em${ block.compareToggle ? ' class="sv-oncmp"' : '' }>${ this.fmt(prev.values[i], f) }</em>` : '' }`;
        hover += `<div class="sv-hc" style="left:${ this.pct(X(i) - w / 2) }"><i${ end } style="bottom:${ this.pct(100 - Y(series[0].values[i])) }"></i><span class="sv-tip${ this.edge(i, n) }">${ tip }</span></div>`;
        continue;
      }
      const dots = series.map(s => `<i${ end } style="--c:${ s.c };bottom:${ this.pct(100 - Y(s.values[i])) }"></i>`).join('');
      const rows = series.map(s => `<p class="sv-tr"><i class="sv-sw" style="--c:${ s.c }"></i><span>${ this.esc(s.name || 'Value') }</span><b>${ this.fmt(s.values[i], f) }</b></p>`).join('')
        + (prev ? `<p class="sv-srow sv-pr${ block.compareToggle ? ' sv-oncmp' : '' }"><i class="sv-sw sv-dash"></i><span>${ this.esc(prev.name) }</span><b>${ this.fmt(prev.values[i], f) }</b></p>` : '');
      hover += `<div class="sv-hc" style="left:${ this.pct(X(i) - w / 2) }">${ dots }<span class="sv-tip${ this.edge(i, n) }"><s>${ this.esc(x[i]) }</s>${ rows }</span></div>`;
    }

    const plot = `<div class="sv-plot" style="--h:${ h }px">${ y }<div class="sv-area" style="--w:${ this.pct(w) }${ single ? `;--c:${ series[0].c }` : '' }">${ grid }${ marks }${ hover }</div>${ this.xAxis(x, X) }</div>`;
    const legendItems: Array<[string, string, string?]> = [
      ...series.map((s): [string, string, string?] => [s.name || 'Value', s.c]),
      ...(prev && !block.compareToggle ? [[prev.name, PlaybookRenderer.PREV, 'dash'] as [string, string, string?]] : []),
    ];
    const leg = single && !prev ? '' : this.legend(legendItems);
    if (options.bare) return plot;
    return `${ leg ? `<div class="sv-chartbar">${ leg }</div>` : '' }${ plot }${ block.table === false ? '' : this.tableView(x, [...series, ...(prev ? [prev] : [])], f) }`;
  }

  private barsBody(block: Record<string, any>): string {
    const x: unknown[] = block.x;
    const series = (block.series as Array<Record<string, any>>).map((s, i) => ({
      ...s,
      name:   s.name as string | undefined,
      values: s.values as number[],
      c:      this.esc(block.series.length === 1 ? (block.color || PlaybookRenderer.ACCENT) : PlaybookRenderer.SERIES[i]),
    }));
    const f = block.format as FormatSpec;
    const n = x.length;
    const totals = x.map((_, i) => series.reduce((acc, s) => acc + (s.values[i] || 0), 0));
    const scale = this.niceScale(Math.max(...totals), 0, block.ticks || 3);
    const { y, grid } = this.axes(scale, f);
    const single = series.length === 1;
    const maxI = totals.indexOf(Math.max(...totals));
    const caps = new Set(block.labels === 'all' ? x.map((_, i) => i) : block.labels === 'none' ? [] : [maxI]);

    const cols = x.map((label, i) => {
      const v = this.pct((totals[i] / scale.hi) * 100);
      const inner = single
        ? `<i style="--c:${ block.highlight === 'last' && i !== n - 1 ? 'var(--a-border3)' : series[0].c }"></i>`
        : `<i class="sv-stack">${ series.map(s => `<u style="--c:${ s.c };flex-grow:${ s.values[i] || 0 }"></u>`).join('') }</i>`;
      const rows = single
        ? `<span class="sv-tr"><span>${ this.esc(series[0].name || 'Value') }</span><b>${ this.fmt(totals[i], f) }</b></span>`
        : `${ series.map(s => `<span class="sv-tr"><i class="sv-sw sv-dot" style="--c:${ s.c }"></i><span>${ this.esc(s.name || 'Value') }</span><b>${ this.fmt(s.values[i], f) }</b></span>`).join('') }<span class="sv-tr"><span>Total</span><b>${ this.fmt(totals[i], f) }</b></span>`;
      return `<div class="sv-col" tabindex="0" style="--v:${ v };--i:${ i }">${ inner }${ caps.has(i) ? `<span class="sv-cap">${ this.fmt(totals[i], f) }</span>` : '' }<span class="sv-tip${ this.edge(i, n) }"><span class="sv-tt">${ this.esc(label) }</span>${ rows }</span></div>`;
    }).join('');

    const every = Math.ceil(n / 12);
    const xl = `<div class="sv-xc">${ x.map((label, i) => `<span>${ i % every === 0 || i === n - 1 ? this.esc(label) : '' }</span>`).join('') }</div>`;
    return `${ single ? '' : `<div class="sv-chartbar">${ this.legend(series.map(s => [s.name || 'Value', s.c, 'dot'])) }</div>` }<div class="sv-plot" style="--h:${ +(block.height || 200) }px">${ y }<div class="sv-area" style="cursor:default">${ grid }<div class="sv-cols">${ cols }</div></div>${ xl }</div>${ block.table === false ? '' : this.tableView(x, series, f) }`;
  }

  private breakdown(options: {
    title?:     string;
    unit?:      string;
    items:      Array<{ label: string; value: number; note?: string; highlight?: boolean }>;
    format?:    FormatSpec;
    max?:       number;
    sort?:      boolean;
    highlight?: string;
  }): string {
    const sort = options.sort !== false;
    const list = sort ? [...options.items].sort((p, q) => q.value - p.value) : options.items;
    const max = options.max || Math.max(...list.map(i => i.value)) || 1;
    const lis = list.map((it, i) => `<li title="${ this.esc(it.label) }: ${ this.esc(this.fmt(it.value, options.format)) }"><span class="sv-bar${ it.highlight || options.highlight === it.label ? ' sv-hi' : '' }" style="--i:${ i };clip-path:inset(0 ${ (100 - this.clamp01((it.value / max) * 100)).toFixed(2) }% 0 0 round 6px)"></span><span class="sv-rn">${ this.esc(it.label) }</span><span class="sv-rv">${ this.fmt(it.value, options.format) }${ it.note ? `<small>${ this.esc(it.note) }</small>` : '' }</span></li>`).join('');
    return `<div class="sv-bd">${ options.title || options.unit ? `<div class="sv-bdh"><h3>${ this.esc(options.title || '') }</h3><span>${ this.esc(options.unit || '') }</span></div>` : '' }<ul>${ lis }</ul></div>`;
  }

  private hbarsBlock(block: Record<string, any>): string {
    return `<section class="sv-card"${ block.span ? ` style="grid-column:span ${ +block.span }"` : '' }>${ this.head(block) }${ this.breakdown({
      items:  block.items,
      format: block.format,
      max:    block.max,
      sort:   block.sort !== false,
      unit:   block.unit,
    }).replace('class="sv-bd"', 'class="sv-bd" style="padding-top:10px"') }</section>`;
  }

  private funnelBlock(block: Record<string, any>): string {
    const steps: Array<{ label: string; value: number }> = block.steps;
    const top = steps[0]?.value || 1;
    const items = steps.map((s, i) => ({
      label: s.label,
      value: s.value,
      note:  i === 0 ? (block.topNote || '100%') : `${ ((s.value / top) * 100).toFixed(1) }% · ${ ((s.value / (steps[i - 1].value || 1)) * 100).toFixed(0) }% step`,
    }));
    return `<section class="sv-card">${ this.head(block) }${ this.breakdown({
      items,
      format: block.format,
      max:    top,
      sort:   false,
      unit:   block.unit,
    }).replace('class="sv-bd"', 'class="sv-bd sv-fn" style="padding-top:10px"') }</section>`;
  }

  private stackedBody(block: Record<string, any>): string {
    const keys: string[] = block.keys;
    const rows = (block.rows as Array<{ label?: string; values: number[] }>).map(r => {
      const tot = r.values.reduce((a, v) => a + v, 0) || 1;
      const segs = r.values.map((v, i) => `<i title="${ this.esc(keys[i]) }: ${ this.esc(this.fmt(v, block.format)) } (${ Math.round((v / tot) * 100) }%)" style="--c:${ PlaybookRenderer.SERIES[i] };flex-grow:${ v }"></i>`).join('');
      return `<span class="sv-rn">${ this.esc(r.label || '') }</span><div class="sv-stkbar">${ segs }</div>`;
    }).join('');
    return `<div class="sv-stk">${ rows }</div><div style="margin-top:14px">${ this.legend(keys.map((k, i) => [k, PlaybookRenderer.SERIES[i], 'dot'])) }</div>`;
  }

  private donutBody(block: Record<string, any>): string {
    let items: Array<{ label: string; value: number }> = [...block.items].sort((p, q) => q.value - p.value);
    if (items.length > 6) {
      const rest = items.slice(5).reduce((a, i) => a + i.value, 0);
      items = [...items.slice(0, 5), { label: 'Other', value: rest }];
    }
    const tot = items.reduce((a, i) => a + i.value, 0) || 1;
    let angle = 0;
    const gap = items.length > 1 ? 1.6 : 0;
    const stops = items.map((it, i) => {
      const c = PlaybookRenderer.SERIES[i];
      const start = angle;
      angle += (it.value / tot) * 360;
      return `${ c } ${ start.toFixed(2) }deg ${ (angle - gap).toFixed(2) }deg,transparent ${ (angle - gap).toFixed(2) }deg ${ angle.toFixed(2) }deg`;
    }).join(',');
    const rows = items.map((it, i) => `<div class="sv-drow" style="--c:${ PlaybookRenderer.SERIES[i] }"><i></i><span>${ this.esc(it.label) }</span><em>${ this.fmt(it.value, block.format) }</em><b>${ Math.round((it.value / tot) * 100) }%</b></div>`).join('');
    return `<div class="sv-donutw"><div class="sv-ring"><i style="background:conic-gradient(${ stops })"></i><div class="sv-center"><small>${ this.esc(block.centerLabel || 'Total') }</small><b>${ this.esc(block.centerValue ?? this.fmt(tot, block.format)) }</b>${ block.centerMeta ? `<em>${ this.esc(block.centerMeta) }</em>` : '' }</div></div><div class="sv-dl">${ rows }</div></div>`;
  }

  private metersBody(block: Record<string, any>): string {
    return (block.items as Array<Record<string, any>>).map(it => {
      const p = this.clamp01((it.value / (it.max || 100)) * 100);
      const f = it.format || block.format;
      return `<div class="sv-meter${ it.status ? ` sv-${ it.status }` : '' }"><div class="sv-mh"><span>${ this.esc(it.label) }</span><span><b>${ this.fmt(it.value, f) }</b>${ it.max ? ` / ${ this.fmt(it.max, f) }` : '' }${ it.statusLabel ? ` · ${ this.esc(it.statusLabel) }` : '' }</span></div><div class="sv-track"><i style="--v:${ this.pct(p) }"></i></div></div>`;
    }).join('');
  }

  private gaugeBody(block: Record<string, any>): string {
    const max = block.max ?? 100;
    const min = block.min ?? 0;
    const p = Math.max(0, Math.min(1, (block.value - min) / (max - min)));
    return `<div class="sv-gauge${ block.status ? ` sv-${ block.status }` : '' }" style="--p:${ p.toFixed(4) }"><i></i><div class="sv-center"><b>${ this.fmt(block.value, block.format) }</b><small>${ this.esc(block.label || `${ Math.round(p * 100) }% of ${ this.fmt(max, block.format) }`) }</small></div></div><div class="sv-gscale"><span>${ this.fmt(min, block.format) }</span><span>${ this.fmt(max, block.format) }</span></div>`;
  }

  private heatBody(block: Record<string, any>): string {
    const cols: unknown[] = block.cols;
    const rows: Array<{ label: string; values: number[] }> = block.rows;
    const max = Math.max(...rows.flatMap(r => r.values)) || 1;
    const lvl = (v: number) => (v <= 0 ? 0 : Math.max(1, Math.ceil((v / max) * 5)));
    const show = new Set(this.pickLabels(cols.length, block.maxColLabels || 8));
    let html = `<span></span>${ cols.map((c, i) => `<span style="text-align:center">${ show.has(i) ? this.esc(c) : '' }</span>`).join('') }`;
    rows.forEach((r, ri) => {
      html += `<span style="padding-right:6px">${ this.esc(r.label) }</span>${ r.values.map((v, i) => `<i data-l="${ lvl(v) }" style="animation-delay:${ ri * 30 + i * 12 }ms" title="${ this.esc(r.label) } · ${ this.esc(cols[i]) }: ${ this.esc(this.fmt(v, block.format)) }"></i>`).join('') }`;
    });
    const lg = `<div class="sv-heatlg">Less ${ [0, 1, 2, 3, 4, 5].map(l => `<i class="" style="background:${ l === 0 ? 'var(--a-muted)' : l === 5 ? 'var(--a-accent)' : `color-mix(in oklab,var(--a-accent) ${ [0, 16, 32, 50, 72][l] }%,var(--a-surface))` }"></i>`).join('') } More</div>`;
    return `<div class="sv-heat" style="--cols:${ cols.length }">${ html }</div>${ lg }`;
  }

  private tableBody(block: Record<string, any>): string {
    const cols: Array<Record<string, any>> = block.columns;
    const rows: Array<Record<string, any>> = block.rows;
    const maxes = Object.fromEntries(cols.filter(c => c.type === 'bar').map(c => [c.key, Math.max(...rows.map(r => +r[c.key] || 0)) || 1]));
    const num = (c: Record<string, any>) => ['num', 'delta', 'bar'].includes(c.type);
    const cell = (c: Record<string, any>, r: Record<string, any>) => {
      const v = r[c.key];
      if (c.type === 'bar') return `<td><span class="sv-cb"><i style="--v:${ this.pct((v / maxes[c.key]) * 100) }"></i>${ this.fmt(v, c.format) }</span></td>`;
      if (c.type === 'status') {
        const s = r[`${ c.key }Status`] || r.status || 'neutral';
        return `<td><span class="sv-stat sv-${ this.esc(s) }">${ this.esc(v) }</span></td>`;
      }
      if (c.type === 'delta') return `<td class="sv-ra">${ this.deltaHtml(v, { upIsGood: c.upIsGood !== false, format: c.format }) }</td>`;
      if (c.type === 'num') return `<td class="sv-ra">${ this.fmt(v, c.format) }</td>`;
      return `<td${ c.muted ? ' class="sv-mute"' : '' }>${ this.esc(v) }</td>`;
    };
    const header = cols.map(c => `<th${ num(c) && c.type !== 'bar' ? ' class="sv-ra"' : '' }>${ this.esc(c.label) }</th>`).join('');
    const bodyRows = rows.map(r => {
      const sc = block.tint && cols.find(c => c.type === 'status');
      const s = sc ? (r[`${ sc.key }Status`] || r.status || 'neutral') : '';
      return `<tr${ sc ? ` class="sv-srow sv-${ this.esc(s) }"` : '' }>${ cols.map(c => cell(c, r)).join('') }</tr>`;
    }).join('');
    return `<div class="sv-tw"><table class="sv-table"><thead><tr>${ header }</tr></thead><tbody>${ bodyRows }</tbody></table></div>`;
  }

  private timelineBody(block: Record<string, any>): string {
    return `<div class="sv-tl">${ (block.items as Array<Record<string, any>>).map((it, i) => `<div class="sv-tli${ it.status ? ` sv-${ it.status }` : '' }" style="--i:${ i }"><i></i><div><b>${ this.esc(it.title) }</b>${ it.text ? `<span>${ this.esc(it.text) }</span>` : '' }</div><time>${ this.esc(it.time || '') }</time></div>`).join('') }</div>`;
  }

  private bulletsBody(block: Record<string, any>): string {
    const items: Array<Record<string, any>> = block.items;
    const rows = items.map(it => {
      const f = it.format || block.format;
      const max = it.max || Math.max(it.value, it.target || 0, it.previous || 0) * 1.08 || 1;
      const P = (v: number) => this.pct(this.clamp01((v / max) * 100));
      const note = it.target ? (it.value >= it.target ? 'On target' : `${ this.fmt(it.target - it.value, f) } to go`) : '';
      return `<div class="sv-bullet" title="${ this.esc(it.label) }: ${ this.esc(this.fmt(it.value, f)) }${ it.target ? ` · target ${ this.esc(this.fmt(it.target, f)) }` : '' }${ it.previous ? ` · previous ${ this.esc(this.fmt(it.previous, f)) }` : '' }"><span>${ this.esc(it.label) }</span><div class="sv-bt">${ it.previous ? `<i class="sv-pv" style="--pv:${ P(it.previous) }"></i>` : '' }<i class="sv-cv" style="--v:${ P(it.value) }"></i>${ it.target ? `<i class="sv-tg" style="--t:${ P(it.target) }"></i>` : '' }</div><span><b style="font-weight:500">${ this.fmt(it.value, f) }</b>${ note ? `<small>${ note }</small>` : '' }</span></div>`;
    }).join('');
    const keys: Array<[string, string]> = [['Current', PlaybookRenderer.ACCENT]];
    if (items.some(i => i.previous)) keys.push(['Previous', 'var(--a-border3)']);
    if (items.some(i => i.target)) keys.push(['Target', 'var(--a-fg)']);
    return `${ rows }<div style="margin-top:8px">${ this.legend(keys) }</div>`;
  }

  private kpiInner(item: Record<string, any>): string {
    const spark = Array.isArray(item.spark) && item.spark.length
      ? (() => {
        const m = Math.max(...(item.spark as number[])) || 1;
        return `<div class="sv-spark">${ (item.spark as number[]).map((v, i) => `<i style="--v:${ this.pct((v / m) * 100) };animation-delay:${ i * 25 }ms"></i>`).join('') }</div>`;
      })()
      : '';
    return `<span class="sv-kl">${ this.esc(item.label) }</span><span class="sv-kv sv-in">${ this.esc(this.fmt(item.value, item.format)) }</span>${ this.deltaHtml(item.delta, { upIsGood: item.upIsGood !== false, period: item.period, format: item.deltaFormat }) }${ spark }`;
  }

  private kpisBlock(block: Record<string, any>): string {
    return `<div class="sv-kpis sv-solo">${ (block.items as Array<Record<string, any>>).map(it => `<div class="sv-kpi">${ this.kpiInner(it) }</div>`).join('') }</div>`;
  }

  private heroBlock(block: Record<string, any>): string {
    const chart = block.trend
      ? `<div class="sv-chart">${ this.lineBody({
        x:      block.trend.x || (block.trend.values as number[]).map((_, i) => String(i + 1)),
        series: [{ name: block.label, values: block.trend.values }],
        format: block.format,
        height: block.trend.height || 96,
        ticks:  2,
        table:  false,
      }, { bare: true }).replace('class="sv-plot"', 'class="sv-plot" data-mini') }</div>`
      : '';
    return `<section class="sv-card sv-hero"><span class="sv-kl">${ this.esc(block.label) }</span><div class="sv-hv sv-in">${ this.esc(this.fmt(block.value, block.format)) }</div><div class="sv-meta"><span>${ this.deltaHtml(block.delta, { upIsGood: block.upIsGood !== false, period: block.period, format: block.deltaFormat }) }</span><span>${ this.esc(block.meta || '') }</span></div>${ block.note ? `<p class="sv-sub" style="margin-top:8px">${ this.rich(block.note) }</p>` : '' }${ chart }</section>`;
  }

  private radios(name: string, kind: string, count: number, selected = 0): string {
    return [...Array(count).keys()].map(i => `<input type="radio" class="sv-${ kind }${ i }" name="${ name }" id="${ name }${ i }"${ i === selected ? ' checked' : '' }>`).join('');
  }

  private seg(name: string, labels: string[]): string {
    return `<div class="sv-seg" role="group">${ labels.map((l, i) => `<label class="sv-lr${ i }" for="${ name }${ i }"><span>${ this.esc(l) }</span></label>`).join('') }</div>`;
  }

  private tabsBlock(block: Record<string, any>, session: RenderSession): string {
    const g = this.uid(session);
    const tabs: Array<Record<string, any>> = block.tabs;
    const panels = tabs.map((t, i) => `<div class="sv-onr${ i }">${ t.blocks
      ? `<div class="sv" style="gap:12px">${ (t.blocks as Array<Record<string, any>>).map(child => this.renderBlock(child, session)).join('') }</div>`
      : this.renderBody(String(t.type || block.chart), t)
    }</div>`).join('');
    const subs = tabs.some(t => t.subtitle)
      ? tabs.map((t, i) => `<span class="sv-onr${ i }">${ this.esc(t.subtitle || block.subtitle || '') }</span>`).join('')
      : this.esc(block.subtitle || '');
    return `<section class="sv-card sv-st"${ block.span ? ` style="grid-column:span ${ +block.span }"` : '' }>${ this.radios(g, 'r', tabs.length, block.selected || 0) }<div class="sv-head"><div>${ block.title ? `<h2>${ this.esc(block.title) }</h2>` : '' }<p>${ subs }</p></div>${ this.seg(g, tabs.map(t => String(t.label))) }</div><div class="sv-body">${ panels }</div></section>`;
  }

  private dashboardBlock(block: Record<string, any>, session: RenderSession): string {
    const g = this.uid(session);
    const ranges: Array<Record<string, any>> = block.ranges;
    const metrics: Array<Record<string, any>> = block.metrics;
    const hasPrev = ranges.some(r => (r.metrics as Array<Record<string, any>>).some(m => m.previous));
    const inputs = this.radios(`${ g }m`, 'm', metrics.length, block.metric || 0)
      + this.radios(`${ g }r`, 'r', ranges.length, block.range ?? 0)
      + (hasPrev ? `<input type="checkbox" class="sv-cmp" id="${ g }c"${ block.compare ? ' checked' : '' }>` : '');
    const segLabels = ranges.map((r, i) => `<label class="sv-lr${ i }" for="${ g }r${ i }"><span>${ this.esc(r.label) }</span></label>`).join('');
    const sub = ranges.map((r, i) => `<span class="sv-onr${ i }">${ this.esc(r.subtitle || block.subtitle || '') }</span>`).join('');
    const header = `<div class="sv-head" style="padding-bottom:16px"><div>${ block.title ? `<h2>${ this.esc(block.title) }</h2>` : '' }<p>${ sub }</p></div>${ ranges.length > 1 ? `<div class="sv-seg" role="group">${ segLabels }</div>` : '' }</div>`;
    const kpis = `<div class="sv-kpis">${ metrics.map((m, mi) => `<label class="sv-kpi sv-lm${ mi }" for="${ g }m${ mi }"><span class="sv-kl">${ this.esc(m.label) }</span>${ ranges.map((r, ri) => {
      const v = r.metrics[mi];
      return `<span class="sv-onr${ ri }" style="display:grid;gap:2px"><span class="sv-kv sv-in">${ this.esc(this.fmt(v.value, m.format)) }</span>${ this.deltaHtml(v.delta, { upIsGood: m.upIsGood !== false, format: m.deltaFormat }) || '<span class="sv-delta sv-flat">&nbsp;</span>' }</span>`;
    }).join('') }</label>`).join('') }</div>`;
    const chartbar = `<div class="sv-chartbar">${ metrics.map((m, mi) => `<span class="sv-onm${ mi }">${ this.legend([[String(m.label), PlaybookRenderer.ACCENT]]) }</span>`).join('') }${ hasPrev ? `<label class="sv-cmpb" for="${ g }c"><span class="sv-chk">✓</span>Compare</label>` : '' }</div>`;
    let panels = '';
    ranges.forEach((r, ri) => metrics.forEach((m, mi) => {
      const v = r.metrics[mi];
      const chart = this.lineBody({
        x:             r.x,
        series:        [{ name: m.label, values: v.series }],
        previous:      v.previous ? { name: 'Previous', values: v.previous } : null,
        compareToggle: true,
        format:        m.format,
        height:        block.height || 200,
        table:         false,
      }, { bare: true });
      panels += `<div class="sv-onr${ ri } sv-onm${ mi }">${ chart }</div>`;
    }));
    const bds = ranges.map((r, ri) => (Array.isArray(r.breakdowns) && r.breakdowns.length
      ? `<div class="sv-split sv-onr${ ri }">${ r.breakdowns.map((bd: Record<string, any>) => this.breakdown({
        title:  bd.title,
        unit:   bd.unit,
        items:  bd.items,
        format: bd.format,
      })).join('') }</div>`
      : '')).join('');
    return `<section class="sv-card sv-st" style="overflow:hidden">${ inputs }${ header }${ kpis }<div class="sv-body" style="padding-top:16px">${ chartbar }${ panels }</div>${ bds }</section>`;
  }

  private renderBody(type: string, block: Record<string, any>): string {
    switch (type) {
      case 'line':
      case 'area':
        return this.lineBody(block);
      case 'bars':
        return this.barsBody(block);
      case 'stacked':
        return this.stackedBody(block);
      case 'donut':
        return this.donutBody(block);
      case 'meters':
        return this.metersBody(block);
      case 'gauge':
        return this.gaugeBody(block);
      case 'heatmap':
        return this.heatBody(block);
      case 'table':
        return this.tableBody(block);
      case 'timeline':
        return this.timelineBody(block);
      case 'bullets':
        return this.bulletsBody(block);
      default:
        throw new Error(`Unknown block type: ${ type }`);
    }
  }

  private renderBlock(block: Record<string, any>, session: RenderSession): string {
    switch (block.type) {
      case 'heading':
        return `<div class="sv-hd${ block.status ? ` sv-hds sv-${ block.status }` : '' }" style="padding:4px 2px 2px"><p class="sv-title">${ this.esc(block.title) }${ block.badge ? ` <span class="sv-badge">${ this.esc(block.badge) }</span>` : '' }</p>${ block.subtitle ? `<p class="sv-subtitle">${ this.esc(block.subtitle) }</p>` : '' }</div>`;
      case 'stats':
      case 'kpis':
        return this.kpisBlock(block);
      case 'hero':
        return this.heroBlock(block);
      case 'callout':
        return `<div class="sv-note"><span>${ block.title ? `<b>${ this.esc(block.title) }</b> ` : '' }${ this.rich(block.text) }</span></div>`;
      case 'grid':
        return `<div class="sv-grid" style="--min:${ block.min || 300 }px">${ (block.items as Array<Record<string, any>>).map(child => this.renderBlock(child, session)).join('') }</div>`;
      case 'tabs':
        return this.tabsBlock(block, session);
      case 'dashboard':
        return this.dashboardBlock(block, session);
      case 'hbars':
      case 'breakdown':
        return this.hbarsBlock(block);
      case 'funnel':
        return this.funnelBlock(block);
      default:
        return this.card(block, this.renderBody(String(block.type), block));
    }
  }
}
