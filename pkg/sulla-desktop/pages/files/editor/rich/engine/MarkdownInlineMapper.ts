// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { decodeNamedCharacterReference } from 'decode-named-character-reference';
import type { Node as ProseMirrorNode, Schema } from 'prosemirror-model';

import type { MarkdownAstNode as AstNode } from './MarkdownAstNode';
import type { MarkdownMarkSource, MarkdownSourceMap } from './MarkdownSourceMap';
import type { MarkdownSourceRange } from './MarkdownSchema';

/** Maps mdast phrasing nodes and their inline styles to source-aware PM leaves. */
export class MarkdownInlineMapper {
  constructor(private readonly schema: Schema) {}

  mapInline(nodes: AstNode[], pmFrom: number, source: string, sourceMap: MarkdownSourceMap, marks: ProseMirrorNode['marks'] = []): ProseMirrorNode[] {
    const output: ProseMirrorNode[] = [];
    let position = pmFrom;
    for (const node of nodes) {
      const range = this.range(node);
      const raw = source.slice(range.from, range.to);
      if (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete' || node.type === 'link') {
        const markType = node.type === 'emphasis' ? 'em' : node.type === 'strong' ? 'strong' : node.type === 'delete' ? 'strike' : 'link';
        const delimiter = this.markDelimiter(node.type, raw);
        const mark = markType === 'link'
          ? this.schema.marks.link.create({ href: node.url ?? '', title: node.title ?? null, sourceRange: range, style: raw.startsWith('<') ? 'autolink' : 'inline' })
          : this.schema.marks[markType].create({ delimiter, sourceRange: range });
        const start = position;
        const children = this.mapInline(node.children ?? [], position, source, sourceMap, marks.concat(mark));
        for (const child of children) {
          output.push(child);
          position += child.nodeSize;
        }
        sourceMap.add({ kind: 'block', nodeType: node.type, sourceRange: range, pmFrom: start, pmTo: position, raw });
        continue;
      }
      if (node.type === 'text') {
        const text = node.value ?? raw;
        if (!text) continue;
        const mapped = this.schema.text(text, marks);
        this.addTextEntry(text, raw, range.from, range.to, position, marks, sourceMap);
        output.push(mapped);
        position += mapped.nodeSize;
        continue;
      }
      if (node.type === 'inlineCode') {
        const delimiterLength = Math.max(1, /^`+/.exec(raw)?.[0].length ?? 1);
        const value = node.value ?? '';
        const contentFrom = Math.min(range.to, range.from + delimiterLength);
        const contentTo = Math.max(contentFrom, range.to - delimiterLength);
        const codeMark = this.schema.marks.code.create({ delimiter: '`'.repeat(delimiterLength), sourceRange: range });
        if (value) {
          const mapped = this.schema.text(value, marks.concat(codeMark));
          this.addTextEntry(value, source.slice(contentFrom, contentTo), contentFrom, contentTo, position, marks.concat(codeMark), sourceMap);
          output.push(mapped);
          position += mapped.nodeSize;
        }
        continue;
      }
      if (node.type === 'break') {
        const style = /\\(?:\r\n|\r|\n)$/.test(raw) ? 'backslash' : 'spaces';
        const mapped = this.schema.node('hardBreak', { sourceRange: range, style });
        sourceMap.add({ kind: 'opaque', nodeType: 'break', sourceRange: range, pmFrom: position, pmTo: position + 1, raw });
        output.push(mapped);
        position += mapped.nodeSize;
        continue;
      }
      if (node.type === 'image') {
        const mapped = this.schema.node('image', { sourceRange: range, src: node.url ?? '', alt: node.alt ?? '', title: node.title ?? null });
        sourceMap.add({ kind: 'opaque', nodeType: 'image', sourceRange: range, pmFrom: position, pmTo: position + 1, raw });
        output.push(mapped);
        position += mapped.nodeSize;
        continue;
      }
      if (node.type === 'html' && /^<br\s*\/?>$/i.test(raw.trim())) {
        const mapped = this.schema.node('hardBreak', { sourceRange: range, style: 'html' });
        sourceMap.add({ kind: 'opaque', nodeType: 'break', sourceRange: range, pmFrom: position, pmTo: position + 1, raw });
        output.push(mapped);
        position += mapped.nodeSize;
        continue;
      }
      const opaque = this.mapOpaqueInline(node, position, source, sourceMap, range, raw);
      output.push(opaque);
      position += opaque.nodeSize;
    }
    return output;
  }

  private mapOpaqueInline(node: AstNode, pmFrom: number, source: string, sourceMap: MarkdownSourceMap, range: MarkdownSourceRange, raw: string): ProseMirrorNode {
    let type = 'rawUnknown';
    const attrs: Record<string, unknown> = { raw, sourceRange: range };
    if (node.type === 'html') type = 'htmlInline';
    else if (node.type === 'footnoteReference') {
      type = 'footnoteRef';
      attrs.identifier = node.identifier ?? '';
    } else if (node.type === 'inlineMath') type = 'mathInline';
    else if (node.type === 'linkReference' || node.type === 'imageReference') type = 'refLink';
    const mapped = this.schema.node(type, attrs);
    sourceMap.add({ kind: 'opaque', nodeType: node.type, sourceRange: range, pmFrom, pmTo: pmFrom + 1, raw });
    return mapped;
  }

  addTextEntry(value: string, raw: string, sourceFrom: number, sourceTo: number, pmFrom: number, marks: ProseMirrorNode['marks'], sourceMap: MarkdownSourceMap): void {
    const markSources: MarkdownMarkSource[] = marks.map((mark) => ({
      type: mark.type.name,
      delimiter: String(mark.attrs.delimiter ?? ''),
      sourceRange: mark.attrs.sourceRange as MarkdownSourceRange,
    }));
    sourceMap.add({
      kind: 'text', nodeType: 'text', sourceRange: { from: sourceFrom, to: sourceTo },
      pmFrom, pmTo: pmFrom + value.length, raw, value,
      offsets: this.mapTextOffsets(value, raw, sourceFrom), marks: markSources,
      linePrefix: sourceMap.linePrefix(sourceFrom), continuationPrefix: sourceMap.continuationPrefix(sourceFrom),
    });
  }

  private mapTextOffsets(value: string, raw: string, sourceFrom: number): Array<{ from: number; to: number }> {
    const offsets: Array<{ from: number; to: number }> = [];
    let rawIndex = 0;
    let valueIndex = 0;
    while (valueIndex < value.length) {
      const entityEnd = raw[rawIndex] === '&' ? raw.indexOf(';', rawIndex + 1) : -1;
      if (entityEnd > rawIndex && entityEnd - rawIndex < 40) {
        const entity = raw.slice(rawIndex + 1, entityEnd);
        const decoded = this.decodeEntity(entity);
        if (decoded && value.startsWith(decoded, valueIndex)) {
          for (let offset = 0; offset < decoded.length; offset += 1) offsets.push({ from: sourceFrom + rawIndex, to: sourceFrom + entityEnd + 1 });
          rawIndex = entityEnd + 1;
          valueIndex += decoded.length;
          continue;
        }
      }
      if (raw[rawIndex] === '\\' && rawIndex + 1 < raw.length && raw[rawIndex + 1] === value[valueIndex]) {
        offsets.push({ from: sourceFrom + rawIndex, to: sourceFrom + rawIndex + 2 });
        rawIndex += 2;
        valueIndex += 1;
        continue;
      }
      const rawCodePoint = raw.codePointAt(rawIndex);
      const visibleCodePoint = value.codePointAt(valueIndex);
      if (rawCodePoint !== undefined && rawCodePoint === visibleCodePoint) {
        const units = rawCodePoint > 0xffff ? 2 : 1;
        for (let unit = 0; unit < units; unit += 1) offsets.push({ from: sourceFrom + rawIndex, to: sourceFrom + rawIndex + units });
        rawIndex += units;
        valueIndex += units;
        continue;
      }
      if (raw[rawIndex] === '\r' && value[valueIndex] === '\n') {
        const length = raw[rawIndex + 1] === '\n' ? 2 : 1;
        offsets.push({ from: sourceFrom + rawIndex, to: sourceFrom + rawIndex + length });
        rawIndex += length;
        valueIndex += 1;
        continue;
      }
      const next = raw.indexOf(value[valueIndex], rawIndex + 1);
      const end = next >= 0 ? next : Math.min(raw.length, rawIndex + 1);
      offsets.push({ from: sourceFrom + rawIndex, to: sourceFrom + end });
      rawIndex = Math.max(rawIndex + 1, end);
      valueIndex += 1;
    }
    return offsets;
  }

  private decodeEntity(entity: string): string | null {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const value = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(value) ? String.fromCodePoint(value) : null;
    }
    if (entity.startsWith('#')) {
      const value = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : null;
    }
    return decodeNamedCharacterReference(entity) || null;
  }

  private range(node: AstNode): MarkdownSourceRange {
    return { from: node.position?.start.offset ?? 0, to: node.position?.end.offset ?? 0 };
  }

  private markDelimiter(type: string, raw: string): string {
    if (type === 'strong') return raw.startsWith('__') ? '__' : '**';
    if (type === 'emphasis') return raw.startsWith('_') ? '_' : '*';
    if (type === 'delete') return raw.startsWith('~~~') ? '~~~' : '~~';
    return '';
  }
}
