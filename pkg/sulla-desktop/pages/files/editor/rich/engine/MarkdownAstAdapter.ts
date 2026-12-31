// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { fromMarkdown } from 'mdast-util-from-markdown';
import { frontmatter } from 'micromark-extension-frontmatter';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown } from 'mdast-util-math';
import type { Node as ProseMirrorNode, Schema } from 'prosemirror-model';

import { MarkdownInlineMapper } from './MarkdownInlineMapper';
import type { MarkdownAstNode as AstNode } from './MarkdownAstNode';

import { MarkdownSourceMap } from './MarkdownSourceMap';
import type { MarkdownSourceRange } from './MarkdownSchema';
import type { MarkdownSourceKind } from './MarkdownSourceMap';

export interface ParsedMarkdownDocument {
  doc: ProseMirrorNode;
  sourceMap: MarkdownSourceMap;
}

interface TableCellSpan {
  segmentFrom: number;
  contentFrom: number;
  contentTo: number;
  segmentTo: number;
}

/** Converts micromark/mdast nodes into source-annotated ProseMirror nodes. */
export class MarkdownAstAdapter {
  private readonly inlineMapper: MarkdownInlineMapper;

  constructor(private readonly schema: Schema) {
    this.inlineMapper = new MarkdownInlineMapper(schema);
  }

  parse(source: string, kind: MarkdownSourceKind = 'markdown'): ParsedMarkdownDocument {
    const sourceMap = new MarkdownSourceMap(source, kind);
    const bomLength = source.charCodeAt(0) === 0xFEFF ? 1 : 0;
    const root = kind === 'text' ? null : this.parseAst(source.slice(bomLength));
    if (root && bomLength) this.shiftOffsets(root, bomLength);
    const blocks = kind === 'text'
      ? this.parsePlainText(source, sourceMap)
      : this.mapBlocks(root?.children ?? [], 0, source, sourceMap);
    return { doc: this.schema.node('doc', null, blocks), sourceMap };
  }

  private parseAst(source: string): AstNode {
    return fromMarkdown(source, {
      extensions: [gfm(), frontmatter(['yaml', 'toml']), math()],
      mdastExtensions: [gfmFromMarkdown(), frontmatterFromMarkdown(['yaml', 'toml']), mathFromMarkdown()],
    }) as unknown as AstNode;
  }

  private shiftOffsets(node: AstNode, amount: number): void {
    if (node.position?.start.offset !== undefined) node.position.start.offset += amount;
    if (node.position?.end.offset !== undefined) node.position.end.offset += amount;
    node.children?.forEach(child => this.shiftOffsets(child, amount));
  }

  private parsePlainText(source: string, sourceMap: MarkdownSourceMap): ProseMirrorNode[] {
    if (!source.length) return [];
    const paragraphPosition = 0;
    const inline: ProseMirrorNode[] = [];
    let sourceOffset = 0;
    let pmOffset = paragraphPosition + 1;
    const linePattern = /([^\r\n]*)(\r\n|\r|\n|$)/g;
    for (let match = linePattern.exec(source); match; match = linePattern.exec(source)) {
      const value = match[1];
      if (value) {
        const text = this.schema.text(value);
        const textRange = { from: sourceOffset, to: sourceOffset + value.length };
        sourceMap.add({ kind: 'text', nodeType: 'text', sourceRange: textRange, pmFrom: pmOffset, pmTo: pmOffset + value.length, raw: value, value, offsets: this.identityOffsets(textRange), linePrefix: '', continuationPrefix: '' });
        inline.push(text);
        pmOffset += text.nodeSize;
      }
      sourceOffset += value.length;
      const eol = match[2];
      if (eol) {
        const eolRange = { from: sourceOffset, to: sourceOffset + eol.length };
        inline.push(this.schema.node('hardBreak', { sourceRange: eolRange, style: 'literal' }));
        sourceMap.add({ kind: 'opaque', nodeType: 'hardBreak', sourceRange: eolRange, pmFrom: pmOffset, pmTo: pmOffset + 1, raw: eol });
        sourceOffset += eol.length;
        pmOffset += 1;
      } else {
        break;
      }
      if (sourceOffset === source.length) break;
    }
    const paragraph = this.schema.node('paragraph', { sourceRange: { from: 0, to: source.length } }, inline);
    sourceMap.add({ kind: 'block', nodeType: 'paragraph', sourceRange: { from: 0, to: source.length }, pmFrom: 0, pmTo: paragraph.nodeSize, raw: source });
    return [paragraph];
  }

  private mapBlocks(nodes: AstNode[], pmFrom: number, source: string, sourceMap: MarkdownSourceMap): ProseMirrorNode[] {
    const result: ProseMirrorNode[] = [];
    let position = pmFrom;
    for (const node of nodes) {
      const mapped = this.mapBlock(node, position, source, sourceMap);
      if (!mapped) continue;
      result.push(mapped);
      position += mapped.nodeSize;
    }
    return result;
  }

  private mapBlock(node: AstNode, pmFrom: number, source: string, sourceMap: MarkdownSourceMap): ProseMirrorNode | null {
    const range = this.range(node);
    const raw = source.slice(range.from, range.to);
    let mapped: ProseMirrorNode;
    switch (node.type) {
      case 'paragraph':
        mapped = this.schema.node('paragraph', { sourceRange: range, prefix: sourceMap.linePrefix(range.from) }, this.inlineMapper.mapInline(node.children ?? [], pmFrom + 1, source, sourceMap));
        break;
      case 'heading': {
        const setext = /(?:^|\r?\n)[ \t]{0,3}(=+|-+)[ \t]*$/.exec(raw);
        const atx = /^[ \t]{0,3}(#{1,6})/.exec(raw);
        mapped = this.schema.node('heading', {
          level: node.depth ?? 1, sourceRange: range,
          style: setext ? 'setext' : 'atx', marker: atx?.[1] ?? '#', setextMarker: setext?.[1] ?? null,
          prefix: setext ? '' : sourceMap.linePrefix(range.from),
        }, this.inlineMapper.mapInline(node.children ?? [], pmFrom + 1, source, sourceMap));
        break;
      }
      case 'blockquote':
        mapped = this.schema.node('blockquote', {
          sourceRange: range, marker: /^ {0,3}>/.exec(raw)?.[0].trim() ?? '>', prefix: sourceMap.linePrefix(range.from),
        }, this.mapBlocks(node.children ?? [], pmFrom + 1, source, sourceMap));
        break;
      case 'list':
        mapped = this.mapList(node, pmFrom, source, sourceMap, range, raw);
        break;
      case 'listItem':
        mapped = this.mapListItem(node, pmFrom, source, sourceMap, range, raw);
        break;
      case 'code':
        mapped = this.mapCodeBlock(node, pmFrom, source, sourceMap, range, raw);
        break;
      case 'thematicBreak':
        mapped = this.schema.node('horizontalRule', { sourceRange: range, marker: raw.trim() });
        break;
      case 'table':
        mapped = this.mapTable(node, pmFrom, source, sourceMap, range);
        break;
      case 'yaml':
      case 'toml':
        mapped = this.schema.node('frontMatter', { raw, delimiter: raw.startsWith('+++') ? '+++' : '---', sourceRange: range });
        break;
      case 'math':
        mapped = this.schema.node('mathBlock', { raw, delimiter: raw.startsWith('$$') ? '$$' : '\\[', sourceRange: range });
        break;
      case 'footnoteDefinition':
        mapped = this.schema.node('footnoteDef', { raw, identifier: node.identifier ?? '', sourceRange: range });
        break;
      case 'html':
        mapped = this.schema.node('htmlBlock', { raw, sourceRange: range });
        break;
      default:
        mapped = this.schema.node('htmlBlock', { raw, sourceRange: range });
        break;
    }
    sourceMap.add({ kind: 'block', nodeType: node.type, sourceRange: range, pmFrom, pmTo: pmFrom + mapped.nodeSize, raw });
    return mapped;
  }

  private mapList(node: AstNode, pmFrom: number, source: string, sourceMap: MarkdownSourceMap, range: MarkdownSourceRange, raw: string): ProseMirrorNode {
    const markerMatch = /^ {0,3}(\d+)([.)])/.exec(raw);
    const bulletMatch = /^ {0,3}([-+*])/.exec(raw);
    const tight = !node.spread;
    const children = this.mapBlocks(node.children ?? [], pmFrom + 1, source, sourceMap);
    if (node.ordered) {
      const delimiter = markerMatch?.[2] ?? node.delimiter ?? '.';
      const start = node.start ?? Number(markerMatch?.[1] ?? 1);
      return this.schema.node('orderedList', {
        sourceRange: range, order: start, delimiter, marker: `${ start }${ delimiter }`, tight,
      }, children);
    }
    return this.schema.node('bulletList', { sourceRange: range, marker: bulletMatch?.[1] ?? '-', tight }, children);
  }

  private mapListItem(node: AstNode, pmFrom: number, source: string, sourceMap: MarkdownSourceMap, range: MarkdownSourceRange, raw: string): ProseMirrorNode {
    const marker = /^\s*(?:([-+*])|(\d+[.)]))/.exec(raw)?.[1] ?? '-';
    const check = /\[([ xX])\]/.exec(raw);
    const checkboxRange = check ? { from: range.from + check.index + 1, to: range.from + check.index + 2 } : null;
    const blocks = this.mapBlocks(node.children ?? [], pmFrom + 1, source, sourceMap);
    const listItem = this.schema.node('listItem', {
      sourceRange: range, marker, checked: node.checked ?? null, checkboxRange,
    }, blocks);
    if (checkboxRange) {
      const contentPosition = pmFrom + 1;
      sourceMap.add({
        kind: 'checkbox', nodeType: 'checkbox', sourceRange: checkboxRange,
        pmFrom: contentPosition, pmTo: contentPosition, raw: source.slice(checkboxRange.from, checkboxRange.to),
        metadata: { checked: node.checked ?? false },
      });
    }
    return listItem;
  }

  private mapCodeBlock(node: AstNode, pmFrom: number, source: string, sourceMap: MarkdownSourceMap, range: MarkdownSourceRange, raw: string): ProseMirrorNode {
    const firstLine = raw.split(/\r\n|\r|\n/, 1)[0];
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(firstLine);
    let value = node.value ?? '';
    let bodyFrom = range.from + firstLine.length;
    if (source.startsWith('\r\n', bodyFrom)) bodyFrom += 2;
    else if (source[bodyFrom] === '\r' || source[bodyFrom] === '\n') bodyFrom += 1;
    let bodyTo = bodyFrom + value.length;
    if (fence) {
      const close = raw.lastIndexOf(`${ fence[1][0].repeat(fence[1].length) }`);
      if (close >= firstLine.length) bodyTo = range.from + close;
    } else {
      bodyFrom = range.from;
      const indent = /^[ \t]*/.exec(firstLine)?.[0] ?? '';
      bodyTo = range.to;
      value = value.replace(/^(?: {4}|\t)/gm, '');
      const text = value ? this.schema.text(value) : null;
      const content = text ? [text] : [];
      if (text) this.inlineMapper.addTextEntry(value, source.slice(bodyFrom, bodyTo), bodyFrom, bodyTo, pmFrom + 1, [], sourceMap);
      return this.schema.node('codeBlock', {
        sourceRange: range, fenced: false, fenceChar: '', fenceLength: 0, fenceInfo: '', indent,
      }, content);
    }
    const text = value ? this.schema.text(value) : null;
    const content = text ? [text] : [];
    if (text) this.inlineMapper.addTextEntry(value, source.slice(bodyFrom, bodyTo), bodyFrom, bodyTo, pmFrom + 1, [], sourceMap);
    return this.schema.node('codeBlock', {
      sourceRange: range, fenced: Boolean(fence), fenceChar: fence?.[1][0] ?? '`',
      fenceLength: fence?.[1].length ?? 3, fenceInfo: fence?.[2].trim() ?? '', indent: '',
    }, content);
  }

  private addTextEntry(value: string, raw: string, sourceFrom: number, sourceTo: number, pmFrom: number, _marks: ProseMirrorNode['marks'], sourceMap: MarkdownSourceMap): void {
    const offsets: Array<{ from: number; to: number }> = [];
    let rawOffset = 0;
    for (let index = 0; index < value.length; index += 1) {
      const from = rawOffset;
      const character = value[index];
      if (character === '\n' && raw.startsWith('\r\n', rawOffset)) rawOffset += 2;
      else if (raw[rawOffset] === character) rawOffset += 1;
      else {
        const matchingOffset = raw.indexOf(character, rawOffset);
        rawOffset = matchingOffset >= 0 ? matchingOffset + 1 : Math.min(raw.length, rawOffset + 1);
      }
      offsets.push({ from: sourceFrom + from, to: sourceFrom + rawOffset });
    }
    sourceMap.add({
      kind: 'text', nodeType: 'text', sourceRange: { from: sourceFrom, to: sourceTo },
      pmFrom, pmTo: pmFrom + value.length, raw, value, offsets,
      linePrefix: sourceMap.linePrefix(sourceFrom), continuationPrefix: sourceMap.continuationPrefix(sourceFrom),
    });
  }

  private mapTable(node: AstNode, pmFrom: number, source: string, sourceMap: MarkdownSourceMap, range: MarkdownSourceRange): ProseMirrorNode {
    const rows: ProseMirrorNode[] = [];
    let rowPosition = pmFrom + 1;
    for (const [rowIndex, rowNode] of (node.children ?? []).entries()) {
      const rowRange = this.range(rowNode);
      const lineStart = this.lineStart(source, rowRange.from);
      let lineEnd = this.lineEnd(source, rowRange.from);
      if (lineEnd < 0 || lineEnd > range.to) lineEnd = range.to;
      const spans = this.tableCellSpans(source, lineStart, lineEnd);
      const cells: ProseMirrorNode[] = [];
      let cellPosition = rowPosition + 1;
      for (const [column, cellNode] of (rowNode.children ?? []).entries()) {
        const span = spans[column] ?? { segmentFrom: this.range(cellNode).from, contentFrom: this.range(cellNode).from, contentTo: this.range(cellNode).to, segmentTo: this.range(cellNode).to };
        const cellRange = { from: span.contentFrom, to: span.contentTo };
        const children = this.inlineMapper.mapInline(cellNode.children ?? [], cellPosition + 1, source, sourceMap);
        const left = source.slice(span.segmentFrom, span.contentFrom);
        const right = source.slice(span.contentTo, span.segmentTo);
        const cell = this.schema.node('tableCell', {
          sourceRange: cellRange, align: node.align?.[column] ?? null,
          paddingLeft: left, paddingRight: right,
          leadingPipe: source[lineStart + (source.slice(lineStart, lineEnd).search(/\S/) || 0)] === '|',
          trailingPipe: source.slice(lineStart, lineEnd).trimEnd().endsWith('|'),
        }, children);
        sourceMap.add({
          kind: 'tableCell', nodeType: 'tableCell', sourceRange: cellRange,
          pmFrom: cellPosition + 1, pmTo: cellPosition + cell.nodeSize - 1,
          raw: source.slice(cellRange.from, cellRange.to),
          metadata: { row: rowIndex, column, align: node.align?.[column] ?? null, paddingLeft: left, paddingRight: right, tableRange: range },
        });
        cells.push(cell);
        cellPosition += cell.nodeSize;
      }
      const row = this.schema.node('tableRow', null, cells);
      sourceMap.add({ kind: 'block', nodeType: 'tableRow', sourceRange: rowRange, pmFrom: rowPosition, pmTo: rowPosition + row.nodeSize, raw: source.slice(rowRange.from, rowRange.to), metadata: { row: rowIndex } });
      rows.push(row);
      rowPosition += row.nodeSize;
    }
    return this.schema.node('table', { sourceRange: range, align: node.align ?? [] }, rows);
  }

  private identityOffsets(range: MarkdownSourceRange): Array<{ from: number; to: number }> {
    return Array.from({ length: range.to - range.from }, (_, index) => ({ from: range.from + index, to: range.from + index + 1 }));
  }

  private range(node: AstNode): MarkdownSourceRange {
    return { from: node.position?.start.offset ?? 0, to: node.position?.end.offset ?? 0 };
  }

  private tableCellSpans(source: string, lineStart: number, lineEnd: number): TableCellSpan[] {
    const pipes: number[] = [];
    const line = source.slice(lineStart, lineEnd);
    let codeTicks = 0;
    for (let index = 0; index < line.length; index += 1) {
      if (line[index] === '`' && !this.isEscaped(line, index)) {
        let end = index + 1;
        while (line[end] === '`') end += 1;
        const width = end - index;
        codeTicks = codeTicks === width ? 0 : codeTicks === 0 ? width : codeTicks;
        index = end - 1;
      } else if (line[index] === '|' && codeTicks === 0 && !this.isEscaped(line, index)) {
        pipes.push(index);
      }
    }
    const trimmedStart = line.search(/\S/);
    const trimmedEnd = line.trimEnd().length;
    const leading = pipes.length > 0 && pipes[0] === trimmedStart;
    const trailing = pipes.length > 0 && pipes[pipes.length - 1] === trimmedEnd - 1;
    const separators = pipes.filter((pipe, index) => !(leading && index === 0) && !(trailing && index === pipes.length - 1));
    const bounds = [leading ? pipes[0] + 1 : 0, ...separators, trailing ? pipes[pipes.length - 1] : line.length];
    const spans: TableCellSpan[] = [];
    for (let index = 0; index < bounds.length - 1; index += 1) {
      const segmentFrom = bounds[index];
      const segmentTo = bounds[index + 1];
      const segment = line.slice(segmentFrom, segmentTo);
      const leftTrim = segment.length - segment.trimStart().length;
      const contentLength = segment.trim().length;
      spans.push({
        segmentFrom: lineStart + segmentFrom,
        contentFrom: lineStart + segmentFrom + leftTrim,
        contentTo: lineStart + segmentFrom + leftTrim + contentLength,
        segmentTo: lineStart + segmentTo,
      });
    }
    return spans;
  }

  private isEscaped(text: string, index: number): boolean {
    let slashes = 0;
    for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) slashes += 1;
    return slashes % 2 === 1;
  }

  private lineStart(source: string, offset: number): number {
    if (offset <= 0) return 0;
    return Math.max(source.lastIndexOf('\n', offset - 1), source.lastIndexOf('\r', offset - 1)) + 1;
  }

  private lineEnd(source: string, offset: number): number {
    const nextLf = source.indexOf('\n', offset);
    const nextCr = source.indexOf('\r', offset);
    if (nextLf < 0) return nextCr;
    if (nextCr < 0) return nextLf;
    return Math.min(nextLf, nextCr);
  }
}
