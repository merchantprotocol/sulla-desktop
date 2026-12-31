// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetCellStyle, SpreadsheetStylePatch } from '../SpreadsheetContracts';
import { StreamingXmlTokenizer } from './StreamingXmlTokenizer';
import { XmlTextCodec } from './XmlTextCodec';

interface OoxmlSection {
  name: string;
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
  openTag: string;
  children: Array<{ start: number; end: number; xml: string }>;
}

interface BorderEdges { top: boolean; right: boolean; bottom: boolean; left: boolean }

/** Appends cell styles without changing or renumbering the source workbook's style records. */
export class OoxmlStylesPart {
  private readonly textCodec = new XmlTextCodec();
  private readonly originalBytes: Uint8Array;
  private readonly originalXml: string;
  private readonly namespacePrefix: string;
  private fonts: string[];
  private fills: string[];
  private borders: string[];
  private cellXfs: string[];
  private numFormats: string[];
  private readonly styleCache = new Map<string, number>();

  constructor(bytes: Uint8Array) {
    this.originalBytes = new Uint8Array(bytes);
    this.originalXml = this.textCodec.decode(bytes);
    if (!this.rootRange()) throw new Error('Styles part is missing its styleSheet root');
    this.namespacePrefix = this.readNamespacePrefix(this.originalXml, 'styleSheet');
    this.fonts = this.elements('fonts');
    this.fills = this.elements('fills');
    this.borders = this.elements('borders');
    this.cellXfs = this.elements('cellXfs');
    this.numFormats = this.elements('numFmts');
  }

  static createDefault(): OoxmlStylesPart {
    const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="0"/><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

    return new OoxmlStylesPart(new TextEncoder().encode(xml));
  }

  get changed(): boolean {
    return this.fonts.length !== this.elements('fonts').length
      || this.fills.length !== this.elements('fills').length
      || this.borders.length !== this.elements('borders').length
      || this.cellXfs.length !== this.elements('cellXfs').length
      || this.numFormats.length !== this.elements('numFmts').length;
  }

  clone(): OoxmlStylesPart {
    const copy = new OoxmlStylesPart(this.originalBytes);

    copy.fonts = [...this.fonts];
    copy.fills = [...this.fills];
    copy.borders = [...this.borders];
    copy.cellXfs = [...this.cellXfs];
    copy.numFormats = [...this.numFormats];
    for (const [key, value] of this.styleCache) copy.styleCache.set(key, value);

    return copy;
  }

  readStyle(styleRef: number): SpreadsheetCellStyle {
    const xf = this.cellXfs[styleRef];

    if (!xf) return {};
    const attrs = this.attributes(xf);
    const font = this.fonts[this.numberAttribute(attrs, 'fontId')] ?? '';
    const fill = this.fills[this.numberAttribute(attrs, 'fillId')] ?? '';
    const border = this.borders[this.numberAttribute(attrs, 'borderId')] ?? '';
    const alignment = this.directChild(xf, 'alignment') ?? '';
    const alignmentAttrs = this.attributes(alignment);
    const fontColor = this.colorValue(this.directChild(font, 'color') ?? '');
    const fillColor = this.colorValue(this.directChild(this.directChild(fill, 'patternFill') ?? '', 'fgColor') ?? '');
    const edges: BorderEdges = {
      top: this.hasBorder(border, 'top'), right: this.hasBorder(border, 'right'),
      bottom: this.hasBorder(border, 'bottom'), left: this.hasBorder(border, 'left'),
    };
    const borderColors: Partial<Record<'top' | 'right' | 'bottom' | 'left', string>> = {};

    for (const side of ['top', 'right', 'bottom', 'left'] as const) {
      const color = this.borderColor(border, side);

      if (color) borderColors[side] = color;
    }
    const numberFormat = this.numberFormat(this.numberAttribute(attrs, 'numFmtId'));

    return {
      ...(this.booleanChild(font, 'b') ? { bold: true } : {}),
      ...(this.booleanChild(font, 'i') ? { italic: true } : {}),
      ...(this.booleanChild(font, 'u') ? { underline: true } : {}),
      ...(fontColor ? { fontColor } : {}),
      ...(fillColor ? { fillColor } : {}),
      ...(edges.top || edges.right || edges.bottom || edges.left ? { border: 'all' as const, borderEdges: edges, ...(Object.keys(borderColors).length ? { borderColors } : {}) } : {}),
      ...(numberFormat ? { numberFormat } : {}),
      ...(alignmentAttrs.horizontal === 'left' || alignmentAttrs.horizontal === 'center' || alignmentAttrs.horizontal === 'right'
        ? { horizontalAlign: alignmentAttrs.horizontal } : {}),
      ...(alignmentAttrs.vertical === 'top' ? { verticalAlign: 'top' as const }
        : alignmentAttrs.vertical === 'center' ? { verticalAlign: 'middle' as const }
          : alignmentAttrs.vertical === 'bottom' ? { verticalAlign: 'bottom' as const } : {}),
      ...(alignmentAttrs.wrapText === '1' || alignmentAttrs.wrapText === 'true' ? { wrap: true } : {}),
    };
  }

  applyPatch(styleRef: number, patch: SpreadsheetStylePatch, edges?: BorderEdges): number {
    const sourceXf = this.cellXfs[styleRef];

    if (!sourceXf) throw new Error(`Cell style ${ styleRef } is outside the existing style table`);
    const cacheKey = JSON.stringify([styleRef, patch, edges]);
    const cached = this.styleCache.get(cacheKey);

    if (cached !== undefined) return cached;
    const before = this.readStyle(styleRef);
    const after = { ...before, ...patch, ...(edges ? { borderEdges: edges } : {}) } as SpreadsheetCellStyle;

    if (patch.bold === undefined && patch.italic === undefined && patch.underline === undefined
      && patch.fontColor === undefined && patch.fillColor === undefined && patch.border === undefined
      && patch.numberFormat === undefined && patch.horizontalAlign === undefined
      && patch.verticalAlign === undefined && patch.wrap === undefined) throw new Error('A style edit must set at least one supported property');
    if (patch.border === undefined && this.sameStyle(before, after)) {
      this.styleCache.set(cacheKey, styleRef);
      return styleRef;
    }

    const attrs = this.attributes(sourceXf);
    let xf = sourceXf;

    if (patch.bold !== undefined || patch.italic !== undefined || patch.underline !== undefined || patch.fontColor !== undefined) {
      const fontId = this.numberAttribute(attrs, 'fontId');
      const font = this.updateFont(this.fonts[fontId] ?? `<${ this.elementName('font') }/>`, patch);
      const nextFontId = this.appendUnique(this.fonts, font);

      xf = this.setAttribute(xf, 'fontId', String(nextFontId));
      xf = this.setAttribute(xf, 'applyFont', '1');
    }
    if (patch.fillColor !== undefined) {
      const fillName = this.elementName('fill');
      const patternFillName = this.elementName('patternFill');
      const foregroundName = this.elementName('fgColor');
      const backgroundName = this.elementName('bgColor');
      const fillId = this.appendUnique(this.fills, `<${ fillName }><${ patternFillName } patternType="solid"><${ foregroundName } rgb="${ this.argb(patch.fillColor) }"/><${ backgroundName } indexed="64"/></${ patternFillName }></${ fillName }>`);

      xf = this.setAttribute(xf, 'fillId', String(fillId));
      xf = this.setAttribute(xf, 'applyFill', '1');
    }
    if (patch.border !== undefined) {
      const currentId = this.numberAttribute(attrs, 'borderId');
      const edgeSet = edges ?? this.borderEdges(patch.border);
      const border = this.updateBorder(this.borders[currentId] ?? `<${ this.elementName('border') }/>`, edgeSet);
      const borderId = this.appendUnique(this.borders, border);

      xf = this.setAttribute(xf, 'borderId', String(borderId));
      xf = this.setAttribute(xf, 'applyBorder', '1');
    }
    if (patch.numberFormat !== undefined) {
      const numFmtId = this.formatId(patch.numberFormat);

      xf = this.setAttribute(xf, 'numFmtId', String(numFmtId));
      xf = this.setAttribute(xf, 'applyNumberFormat', '1');
    }
    if (patch.horizontalAlign !== undefined || patch.verticalAlign !== undefined || patch.wrap !== undefined) {
      const alignment = this.updateAlignment(this.directChild(xf, 'alignment') ?? `<${ this.elementName('alignment') }/>`, patch);

      xf = this.upsertOrderedChild(xf, 'alignment', alignment, ['alignment', 'protection', 'extLst']);
      xf = this.setAttribute(xf, 'applyAlignment', '1');
    }
    const styleRefNext = this.appendUnique(this.cellXfs, xf);

    this.styleCache.set(cacheKey, styleRefNext);
    return styleRefNext;
  }

  write(): Uint8Array {
    if (!this.changed) return new Uint8Array(this.originalBytes);
    let xml = this.originalXml;

    xml = this.writeSection(xml, 'numFmts', this.numFormats, this.elements('numFmts'));
    xml = this.writeSection(xml, 'fonts', this.fonts, this.elements('fonts'));
    xml = this.writeSection(xml, 'fills', this.fills, this.elements('fills'));
    xml = this.writeSection(xml, 'borders', this.borders, this.elements('borders'));
    xml = this.writeSection(xml, 'cellXfs', this.cellXfs, this.elements('cellXfs'));

    return this.textCodec.encode(xml, this.originalBytes);
  }

  private updateFont(source: string, patch: SpreadsheetStylePatch): string {
    let font = source;

    if (patch.bold !== undefined) font = this.upsertFontChild(font, 'b', patch.bold ? `<${ this.elementName('b') }/>` : null);
    if (patch.italic !== undefined) font = this.upsertFontChild(font, 'i', patch.italic ? `<${ this.elementName('i') }/>` : null);
    if (patch.underline !== undefined) font = this.upsertFontChild(font, 'u', patch.underline ? `<${ this.elementName('u') }/>` : null);
    if (patch.fontColor !== undefined) font = this.upsertFontChild(font, 'color', `<${ this.elementName('color') } rgb="${ this.argb(patch.fontColor) }"/>`);

    return font;
  }

  private updateBorder(source: string, edges: BorderEdges): string {
    let border = source;

    for (const [name, enabled] of [['left', edges.left], ['right', edges.right], ['top', edges.top], ['bottom', edges.bottom]] as const) {
      const edgeName = this.elementName(name);
      const colorName = this.elementName('color');

      border = this.upsertOrderedChild(border, name, enabled ? `<${ edgeName } style="thin"><${ colorName } auto="1"/></${ edgeName }>` : null,
        ['left', 'right', 'top', 'bottom', 'diagonal', 'vertical', 'horizontal']);
    }

    return border;
  }

  private updateAlignment(source: string, patch: SpreadsheetStylePatch): string {
    let alignment = source;

    if (patch.horizontalAlign !== undefined) alignment = this.setAttribute(alignment, 'horizontal', patch.horizontalAlign);
    if (patch.verticalAlign !== undefined) alignment = this.setAttribute(alignment, 'vertical', patch.verticalAlign === 'middle' ? 'center' : patch.verticalAlign);
    if (patch.wrap !== undefined) alignment = this.setAttribute(alignment, 'wrapText', patch.wrap ? '1' : '0');

    return alignment;
  }

  private formatId(code: string): number {
    const existing = this.numFormats.find(xml => this.attributes(xml).formatCode === code);

    if (existing) return Number(this.attributes(existing).numFmtId);
    for (const [id, known] of this.builtInFormats()) if (known === code) return id;
    const used = this.numFormats.map(xml => Number(this.attributes(xml).numFmtId)).filter(Number.isInteger);
    const id = Math.max(163, ...used) + 1;
    this.numFormats.push(`<${ this.elementName('numFmt') } numFmtId="${ id }" formatCode="${ StreamingXmlTokenizer.escapeAttribute(code) }"/>`);

    return id;
  }

  private numberFormat(id: number): string | undefined {
    if (id === 0) return undefined;
    const custom = this.numFormats.find(xml => Number(this.attributes(xml).numFmtId) === id);

    if (custom) return this.attributes(custom).formatCode;
    return this.builtInFormats().get(id);
  }

  private builtInFormats(): Map<number, string> {
    return new Map([
      [0, 'General'], [1, '0'], [2, '0.00'], [3, '#,##0'], [4, '#,##0.00'],
      [5, '$#,##0;($#,##0)'], [6, '$#,##0;[Red]($#,##0)'], [7, '$#,##0.00;($#,##0.00)'],
      [8, '$#,##0.00;[Red]($#,##0.00)'], [9, '0%'], [10, '0.00%'], [11, '0.00E+00'],
      [12, '# ?/?'], [13, '# ??/??'], [14, 'mm-dd-yy'], [15, 'd-mmm-yy'], [16, 'd-mmm'],
      [17, 'mmm-yy'], [18, 'h:mm AM/PM'], [19, 'h:mm:ss AM/PM'], [20, 'h:mm'], [21, 'h:mm:ss'],
      [22, 'm/d/yy h:mm'], [37, '#,##0;(#,##0)'], [38, '#,##0;[Red](#,##0)'],
      [39, '#,##0.00;(#,##0.00)'], [40, '#,##0.00;[Red](#,##0.00)'],
    ]);
  }

  private borderEdges(border: SpreadsheetStylePatch['border']): BorderEdges {
    if (border === 'all') return { top: true, right: true, bottom: true, left: true };
    if (border === 'outer') return { top: true, right: true, bottom: true, left: true };
    if (border === 'bottom') return { top: false, right: false, bottom: true, left: false };

    return { top: false, right: false, bottom: false, left: false };
  }

  private sameStyle(left: SpreadsheetCellStyle, right: SpreadsheetCellStyle): boolean {
    const normalized = (style: SpreadsheetCellStyle): string => JSON.stringify({
      bold: style.bold ?? false, italic: style.italic ?? false, underline: style.underline ?? false,
      fontColor: style.fontColor ?? '', fillColor: style.fillColor ?? '', numberFormat: style.numberFormat ?? '',
      horizontalAlign: style.horizontalAlign ?? '', verticalAlign: style.verticalAlign ?? '', wrap: style.wrap ?? false,
      borderEdges: style.borderEdges ?? null,
    });

    return normalized(left) === normalized(right);
  }

  private hasBorder(xml: string, name: string): boolean {
    const child = this.directChild(xml, name);

    const style = child ? this.attributes(child).style : undefined;

    return !!style && style !== 'none';
  }

  private borderColor(xml: string, name: string): string | undefined {
    const side = this.directChild(xml, name);
    const color = side ? this.directChild(side, 'color') : null;

    return color ? this.colorValue(color) : undefined;
  }

  private booleanChild(xml: string, name: string): boolean {
    const child = this.directChild(xml, name);

    return !!child && this.attributes(child).val !== '0' && this.attributes(child).val !== 'false';
  }

  private colorValue(xml: string): string | undefined {
    const raw = this.attributes(xml).rgb;

    if (!raw || !/^(?:[\da-f]{6}|[\da-f]{8})$/i.test(raw)) return undefined;
    const rgb = raw.length === 8 ? raw.slice(2) : raw;

    return `#${ rgb.toUpperCase() }`;
  }

  private argb(color: string): string {
    if (!/^#[\da-f]{6}$/i.test(color)) throw new Error('Cell colors must be six-digit hexadecimal colors');

    return `FF${ color.slice(1).toUpperCase() }`;
  }

  private appendUnique(target: string[], xml: string): number {
    const existing = target.indexOf(xml);

    if (existing >= 0) return existing;
    target.push(xml);

    return target.length - 1;
  }

  private numberAttribute(attrs: Record<string, string>, name: string): number {
    const value = Number(attrs[name] ?? 0);

    return Number.isInteger(value) && value >= 0 ? value : 0;
  }

  private attributes(xml: string): Record<string, string> {
    if (!xml) return {};
    const token = new StreamingXmlTokenizer(xml).next();

    return token?.kind === 'start' ? token.attributes : {};
  }

  private elementName(localName: string): string {
    return this.namespacePrefix ? `${ this.namespacePrefix }:${ localName }` : localName;
  }

  private readNamespacePrefix(xml: string, expectedRoot: string): string {
    const tokenizer = new StreamingXmlTokenizer(xml);
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind !== 'start') continue;
      if (token.localName !== expectedRoot) throw new Error(`OOXML part root must be ${ expectedRoot }`);
      const separator = token.name.lastIndexOf(':');
      const prefix = separator < 0 ? '' : token.name.slice(0, separator);
      const namespace = token.attributes[prefix ? `xmlns:${ prefix }` : 'xmlns'];

      if (namespace !== 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
        && namespace !== 'http://purl.oclc.org/ooxml/spreadsheetml/main') {
        throw new Error(`OOXML ${ expectedRoot } root has no supported SpreadsheetML namespace declaration`);
      }
      return prefix;
    }

    throw new Error(`OOXML part is missing its ${ expectedRoot } root`);
  }

  private elements(name: string): string[] {
    const section = this.section(name);

    return section?.children.map(child => child.xml) ?? [];
  }

  private directChild(xml: string, name: string): string | null {
    return this.childElements(xml).find(child => child.name === name)?.xml ?? null;
  }

  private childElements(xml: string): Array<{ name: string; start: number; end: number; xml: string }> {
    const tokenizer = new StreamingXmlTokenizer(xml);
    const children: Array<{ name: string; start: number; end: number; xml: string }> = [];
    let depth = 0;
    let child: { name: string; start: number; depth: number } | null = null;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start') {
        if (depth === 1 && child === null) {
          if (token.selfClosing) children.push({ name: token.localName, start: token.start, end: token.end, xml: token.raw });
          else child = { name: token.localName, start: token.start, depth: depth + 1 };
        }
        if (!token.selfClosing) depth++;
      } else if (token.kind === 'end') {
        if (child && depth === child.depth) {
          children.push({ name: child.name, start: child.start, end: token.end, xml: xml.slice(child.start, token.end) });
          child = null;
        }
        depth--;
      }
    }

    return children;
  }

  private upsertChild(parent: string, name: string, replacement: string | null): string {
    const child = this.childElements(parent).find(item => item.name === name);

    if (child) return `${ parent.slice(0, child.start) }${ replacement ?? '' }${ parent.slice(child.end) }`;
    if (!replacement) return parent;
    const close = /<\/([^>]+)>\s*$/.exec(parent);

    if (!close) {
      if (/\s*\/\s*>$/.test(parent)) {
        const opening = parent.replace(/\s*\/\s*>$/, '>');
        const tagName = /^<([^\s/>]+)/.exec(opening)?.[1] ?? 'element';

        return `${ opening }${ replacement }</${ tagName }>`;
      }
      throw new Error(`Cannot safely add ${ name } to malformed OOXML element`);
    }

    return `${ parent.slice(0, close.index) }${ replacement }${ parent.slice(close.index) }`;
  }

  private upsertFontChild(parent: string, name: string, replacement: string | null): string {
    return this.upsertOrderedChild(parent, name, replacement,
      ['b', 'i', 'u', 'strike', 'outline', 'shadow', 'condense', 'extend', 'sz', 'color', 'name', 'family', 'scheme', 'charset', 'vertAlign']);
  }

  private upsertOrderedChild(parent: string, name: string, replacement: string | null, order: readonly string[]): string {
    const children = this.childElements(parent);
    const child = children.find(item => item.name === name);

    if (child) return `${ parent.slice(0, child.start) }${ replacement ?? '' }${ parent.slice(child.end) }`;
    if (!replacement) return parent;
    const target = order.indexOf(name);
    const later = children.find(item => order.indexOf(item.name) > target);

    if (later) return `${ parent.slice(0, later.start) }${ replacement }${ parent.slice(later.start) }`;
    return this.upsertChild(parent, name, replacement);
  }

  private setAttribute(tag: string, name: string, value: string): string {
    const escaped = StreamingXmlTokenizer.escapeAttribute(value);
    const pattern = new RegExp(`(\\s${ name }\\s*=\\s*)(["'])(.*?)\\2`);

    if (pattern.test(tag)) return tag.replace(pattern, `$1"${ escaped }"`);
    const close = /\s*\/?>$/.exec(tag)?.[0] ?? '>';

    return `${ tag.slice(0, -close.length) } ${ name }="${ escaped }"${ close }`;
  }

  private section(name: string, sourceXml = this.originalXml): OoxmlSection | null {
    const tokenizer = new StreamingXmlTokenizer(sourceXml);
    let rootDepth = 0;
    let section: { start: number; openEnd: number; openTag: string; depth: number; children: Array<{ start: number; end: number; xml: string }> } | null = null;
    let childStart: number | null = null;
    let childDepth = 0;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start') {
        if (rootDepth === 1 && token.localName === name) {
          if (token.selfClosing) return { name, start: token.start, openEnd: token.end, closeStart: token.end, end: token.end, openTag: token.raw, children: [] };
          section = { start: token.start, openEnd: token.end, openTag: token.raw, depth: rootDepth + 1, children: [] };
        } else if (section && rootDepth === section.depth && !token.selfClosing) {
          childStart = token.start;
          childDepth = rootDepth + 1;
        } else if (section && rootDepth === section.depth && token.selfClosing) {
          section.children.push({ start: token.start, end: token.end, xml: token.raw });
        }
        if (!token.selfClosing) rootDepth++;
      } else if (token.kind === 'end') {
        if (section && rootDepth === childDepth && childStart !== null) {
          section.children.push({ start: childStart, end: token.end, xml: sourceXml.slice(childStart, token.end) });
          childStart = null;
        }
        if (section && rootDepth === section.depth) {
          return { name, ...section, closeStart: token.start, end: token.end };
        }
        rootDepth--;
      }
    }

    return null;
  }

  private rootRange(sourceXml = this.originalXml): { closeStart: number; end: number } | null {
    const tokenizer = new StreamingXmlTokenizer(sourceXml);
    let depth = 0;
    let rootName = '';
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && depth === 0 && !token.selfClosing) {
        rootName = token.localName;
        depth = 1;
      } else if (token.kind === 'start' && !token.selfClosing) depth++;
      else if (token.kind === 'end') {
        depth--;
        if (depth === 0 && rootName === 'styleSheet') return { closeStart: token.start, end: token.end };
      }
    }

    return null;
  }

  private writeSection(xml: string, name: string, entries: string[], originals: string[]): string {
    if (entries.length === originals.length) return xml;
    const added = entries.slice(originals.length);
    const section = this.section(name, xml);

    if (section) {
      const openTag = this.setAttribute(section.openTag, 'count', String(entries.length));

      if (/\/\s*>$/.test(section.openTag)) {
        const expandedOpenTag = openTag.replace(/\/\s*>$/, '>');
        const containerName = this.elementName(name);

        return `${ xml.slice(0, section.start) }${ expandedOpenTag }${ added.join('') }</${ containerName }>${ xml.slice(section.end) }`;
      }
      const patches = [
        { start: section.start, end: section.openEnd, replacement: openTag },
        { start: section.closeStart, end: section.closeStart, replacement: added.join('') },
      ];

      for (const patch of patches.sort((left, right) => right.start - left.start)) {
        xml = `${ xml.slice(0, patch.start) }${ patch.replacement }${ xml.slice(patch.end) }`;
      }
      return xml;
    }
    const root = this.rootRange(xml);

    if (!root) throw new Error('Styles part is missing its styleSheet root');
    const order = ['numFmts', 'fonts', 'fills', 'borders', 'cellStyleXfs', 'cellXfs', 'cellStyles', 'dxfs', 'tableStyles', 'colors', 'extLst'];
    const wanted = order.indexOf(name);
    const tokenizer = new StreamingXmlTokenizer(xml);
    let depth = 0;
    let insertion = root.closeStart;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start') {
        if (depth === 1 && order.indexOf(token.localName) > wanted) {
          insertion = token.start;
          break;
        }
        if (!token.selfClosing) depth++;
      } else if (token.kind === 'end') depth--;
    }
    const containerName = this.elementName(name);
    const container = `<${ containerName } count="${ entries.length }">${ added.join('') }</${ containerName }>`;

    return `${ xml.slice(0, insertion) }${ container }${ xml.slice(insertion) }`;
  }
}
