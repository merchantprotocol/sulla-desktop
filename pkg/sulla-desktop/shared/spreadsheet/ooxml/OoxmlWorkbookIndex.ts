// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { OoxmlZipWriter } from './OoxmlZipWriter';
import { OoxmlTablePart, type OoxmlTableDefinition } from './OoxmlTablePart';
import { StreamingXmlTokenizer } from './StreamingXmlTokenizer';
import { XmlTextCodec } from './XmlTextCodec';

export interface OoxmlSheetInfo {
  id: string;
  name: string;
  sheetId: string;
  relationshipId: string;
  partName: string;
  hidden: boolean;
  visibility: 'visible' | 'hidden' | 'veryHidden';
  readOnly: boolean;
  originalTag: string;
  isNew: boolean;
}

export interface OoxmlWorkbookParts {
  workbookName: string;
  relationshipsName: string;
  contentTypesName: string;
  workbookXml: string;
  relationshipsXml: string;
  contentTypesXml: string;
  workbookBytes: Uint8Array;
  relationshipsBytes: Uint8Array;
  contentTypesBytes: Uint8Array;
  sharedStrings: string[];
  stylesName: string | null;
  stylesBytes: Uint8Array | null;
}

export interface OoxmlDefinedName {
  name:string;
  formula:string;
  /** Univer's formula engine scopes names by stable worksheet id, not OOXML index. */
  localSheetId?:string;
  /** An invalid localSheetId must not be reinterpreted as a workbook-scoped name. */
  localSheetScopeUnknown?:boolean;
}

/** Resolves workbook sheet metadata and OOXML relationships without a DOM. */
export class OoxmlWorkbookIndex {
  readonly parts: OoxmlWorkbookParts;
  readonly initialSheets: OoxmlSheetInfo[];
  readonly definedNames:readonly OoxmlDefinedName[];
  readonly tables:readonly OoxmlTableDefinition[];
  readonly preservedFeatures: Array<{ kind: string; sheet: string | null; detail: string }>;
  readonly relationshipIds: readonly string[];
  private readonly textCodec = new XmlTextCodec();

  constructor(private readonly zip: OoxmlZipWriter) {
    const workbookName = 'xl/workbook.xml';
    const relationshipsName = 'xl/_rels/workbook.xml.rels';
    const contentTypesName = '[Content_Types].xml';

    if (!zip.hasPart(workbookName) || !zip.hasPart(relationshipsName) || !zip.hasPart(contentTypesName)) throw new Error('The ZIP package is missing required OOXML workbook parts');
    const workbookBytes = zip.readPart(workbookName);
    const relationshipsBytes = zip.readPart(relationshipsName);
    const contentTypesBytes = zip.readPart(contentTypesName);
    const workbookXml = this.textCodec.decode(workbookBytes);
    const relationshipsXml = this.textCodec.decode(relationshipsBytes);
    const contentTypesXml = this.textCodec.decode(contentTypesBytes);
    const relationships = this.relationships(relationshipsXml);
    this.relationshipIds = [...relationships.keys()];
    const sheets = this.sheets(workbookXml, relationships);
    const sharedRelationship = [...relationships.values()].find(item => item.type.endsWith('/sharedStrings'));
    const sharedName = sharedRelationship ? this.resolvePart(workbookName, sharedRelationship.target) : null;
    const stylesRelationship = [...relationships.values()].find(item => item.type.endsWith('/styles'));
    const stylesName = stylesRelationship ? this.resolvePart(workbookName, stylesRelationship.target) : null;

    this.parts = {
      workbookName, relationshipsName, contentTypesName, workbookXml, relationshipsXml, contentTypesXml,
      workbookBytes, relationshipsBytes, contentTypesBytes,
      sharedStrings: sharedName && zip.hasPart(sharedName) ? this.readSharedStrings(zip.readPart(sharedName)) : [],
      stylesName,
      stylesBytes: stylesName && zip.hasPart(stylesName) ? zip.readPart(stylesName) : null,
    };
    this.initialSheets = sheets.map(sheet => ({ ...sheet, readOnly: sheet.readOnly || this.hasPivotRelationship(sheet.partName) }));
    this.definedNames = this.readDefinedNames(workbookXml, this.initialSheets);
    this.tables = this.readTables(this.initialSheets);
    this.preservedFeatures = this.findPreservedFeatures(workbookXml, sheets);
  }

  encodeXml(xml: string, original: Uint8Array): Uint8Array {
    return this.textCodec.encode(xml, original);
  }

  writeWorkbook(sheets: readonly OoxmlSheetInfo[]): Uint8Array {
    const container = this.container(this.parts.workbookXml, 'sheets');

    if (!container) throw new Error('Workbook is missing its sheets element');
    const oldToNewIndex = this.sheetIndexMapping(sheets);
    const relationshipAttribute = this.relationshipAttributeName();
    const tags = sheets.map(sheet => {
      if (sheet.isNew) return `<sheet name="${ StreamingXmlTokenizer.escapeAttribute(sheet.name) }" sheetId="${ StreamingXmlTokenizer.escapeAttribute(sheet.sheetId) }" ${ relationshipAttribute }="${ StreamingXmlTokenizer.escapeAttribute(sheet.relationshipId) }"${ sheet.visibility === 'visible' ? '' : ` state="${ sheet.visibility }"` }/>`;

      let tag = this.setAttribute(sheet.originalTag, 'name', sheet.name);
      const originalState = /\sstate\s*=\s*(["'])(.*?)\1/.exec(sheet.originalTag)?.[2] ?? 'visible';

      if (originalState !== sheet.visibility) {
        tag = sheet.visibility === 'visible' ? this.removeAttribute(tag, 'state') : this.setAttribute(tag, 'state', sheet.visibility);
      }

      return tag;
    });
    const patches = [
      { start: container.openEnd, end: container.closeStart, replacement: tags.join('') },
      ...this.sheetPositionPatches(oldToNewIndex, sheets.length),
    ];
    const xml = this.applyPatches(this.parts.workbookXml, patches);

    return this.encodeXml(xml, this.parts.workbookBytes);
  }

  writeFullCalcOnLoad(workbookBytes:Uint8Array = this.parts.workbookBytes):Uint8Array {
    const workbookXml = this.textCodec.decode(workbookBytes);
    const tokenizer = new StreamingXmlTokenizer(workbookXml);
    const patches:Array<{ start:number; end:number; replacement:string }> = [];
    const calcPr = [] as Array<{ start:number; end:number; raw:string }>;
    const beforeCalcPr = new Set([
      'oleSize', 'customWorkbookViews', 'pivotCaches', 'smartTagPr', 'smartTagTypes', 'webPublishing',
      'fileRecoveryPr', 'webPublishObjects', 'extLst',
    ]);
    let insertionPoint:number | undefined;
    let prefix = '';
    let workbookDepth:number | undefined;
    let depth = 0;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start') {
        if (token.localName === 'workbook' && workbookDepth === undefined) {
          workbookDepth = depth;
          prefix = token.name.includes(':') ? `${ token.name.split(':')[0] }:` : '';
        } else if (workbookDepth !== undefined && depth === workbookDepth + 1) {
          if (token.localName === 'calcPr') calcPr.push({ start:token.start, end:token.end, raw:token.raw });
          if (beforeCalcPr.has(token.localName) && insertionPoint === undefined) insertionPoint = token.start;
        }
        if (!token.selfClosing) depth++;
      } else if (token.kind === 'end') {
        if (workbookDepth !== undefined && token.localName === 'workbook' && depth === workbookDepth + 1 && insertionPoint === undefined) {
          insertionPoint = token.start;
        }
        depth--;
      }
    }

    if (calcPr.length) {
      const existing = calcPr[calcPr.length - 1];
      patches.push({ start:existing.start, end:existing.end, replacement:this.setAttribute(existing.raw, 'fullCalcOnLoad', '1') });
    } else {
      const point = insertionPoint ?? workbookXml.length;
      patches.push({ start:point, end:point, replacement:`<${ prefix }calcPr fullCalcOnLoad="1"/>` });
    }

    return this.encodeXml(this.applyPatches(workbookXml, patches), workbookBytes);
  }

  validateSheetPositions(sheets: readonly OoxmlSheetInfo[]): void {
    const oldToNewIndex = this.sheetIndexMapping(sheets);

    this.sheetPositionPatches(oldToNewIndex, sheets.length);
  }

  writeRelationships(sheets: readonly OoxmlSheetInfo[], includeStyles = false): Uint8Array {
    const oldIds = new Set(this.initialSheets.map(sheet => sheet.relationshipId));
    const retainedIds = new Set(sheets.map(sheet => sheet.relationshipId));
    const removedIds = new Set([...oldIds].filter(id => !retainedIds.has(id)));
    let additions = sheets.filter(sheet => sheet.isNew).map(sheet =>
      `<Relationship Id="${ StreamingXmlTokenizer.escapeAttribute(sheet.relationshipId) }" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${ StreamingXmlTokenizer.escapeAttribute(sheet.partName.slice('xl/'.length)) }"/>`).join('');
    if (includeStyles && !this.parts.stylesName) {
      const used = new Set([...this.relationshipIds, ...sheets.map(sheet => sheet.relationshipId)]);
      let number = 1;

      while (used.has(`rId${ number }`)) number++;
      additions += `<Relationship Id="rId${ number }" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
    }
    const patches: Array<{ start: number; end: number; replacement: string }> = [];
    const tokenizer = new StreamingXmlTokenizer(this.parts.relationshipsXml);
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'Relationship' && removedIds.has(token.attributes.Id ?? '')) patches.push({ start: token.start, end: token.end, replacement: '' });
    }
    const xml = this.applyPatches(this.parts.relationshipsXml, patches);
    const container = this.container(xml, 'Relationships');

    if (additions && container) {
      const withAdditions = `${ xml.slice(0, container.closeStart) }${ additions }${ xml.slice(container.closeStart) }`;

      return this.encodeXml(withAdditions, this.parts.relationshipsBytes);
    }

    return this.encodeXml(xml, this.parts.relationshipsBytes);
  }

  writeContentTypes(sheets: readonly OoxmlSheetInfo[], includeStyles = false): Uint8Array {
    const oldParts = new Set(this.initialSheets.map(sheet => `/${ sheet.partName }`));
    const retainedParts = new Set(sheets.map(sheet => `/${ sheet.partName }`));
    const removedParts = new Set([...oldParts].filter(part => !retainedParts.has(part)));
    let additions = sheets.filter(sheet => sheet.isNew).map(sheet =>
      `<Override PartName="/${ StreamingXmlTokenizer.escapeAttribute(sheet.partName) }" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
    if (includeStyles && !/PartName=["']\/xl\/styles\.xml["']/.test(this.parts.contentTypesXml)) {
      additions += '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>';
    }
    const patches: Array<{ start: number; end: number; replacement: string }> = [];
    const tokenizer = new StreamingXmlTokenizer(this.parts.contentTypesXml);
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'Override' && removedParts.has(token.attributes.PartName ?? '')) patches.push({ start: token.start, end: token.end, replacement: '' });
    }
    const xml = this.applyPatches(this.parts.contentTypesXml, patches);
    const container = this.container(xml, 'Types');

    if (additions && container) {
      const withAdditions = `${ xml.slice(0, container.closeStart) }${ additions }${ xml.slice(container.closeStart) }`;

      return this.encodeXml(withAdditions, this.parts.contentTypesBytes);
    }

    return this.encodeXml(xml, this.parts.contentTypesBytes);
  }

  relationshipTarget(partName: string): string {
    const path = partName.split('/');
    const base = path.pop() ?? '';

    return `${ path.join('/') }/_rels/${ base }.rels`;
  }

  resolvePart(basePart: string, target: string): string {
    const path = target.startsWith('/') ? [] : basePart.split('/').slice(0, -1);
    const pieces = (target.startsWith('/') ? target.slice(1) : target).split('/');

    for (const piece of pieces) {
      if (!piece || piece === '.') continue;
      if (piece === '..') path.pop();
      else path.push(piece);
    }

    return path.join('/');
  }

  private readDefinedNames(xml:string, sheets:readonly OoxmlSheetInfo[]):OoxmlDefinedName[] {
    const tokenizer = new StreamingXmlTokenizer(xml);
    const names:OoxmlDefinedName[] = [];
    let current:{ name:string; localSheetId?:string; localSheetScopeUnknown?:boolean; formula:string } | null = null;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'definedName') {
        const name = token.attributes.name;
        if (!name) continue;
        const localSheetIndex = token.attributes.localSheetId;
        const scope = localSheetIndex === undefined ? {} : this.definedNameScope(localSheetIndex, sheets);
        current = { name, formula:'', ...scope };
        if (token.selfClosing) {
          current = null;
          continue;
        }
      } else if (current && token.kind === 'text') {
        current.formula += StreamingXmlTokenizer.decodeEntities(token.raw);
      } else if (current && token.kind === 'end' && token.localName === 'definedName') {
        if (current.formula.trim()) names.push(current);
        current = null;
      }
    }

    return names;
  }

  private definedNameScope(indexText:string, sheets:readonly OoxmlSheetInfo[]):Pick<OoxmlDefinedName, 'localSheetId' | 'localSheetScopeUnknown'> {
    if (!/^\d+$/u.test(indexText)) return { localSheetScopeUnknown:true };
    const index = Number(indexText);
    const sheet = Number.isSafeInteger(index) ? sheets[index] : undefined;

    return sheet ? { localSheetId:sheet.id } : { localSheetScopeUnknown:true };
  }

  private readTables(sheets:readonly OoxmlSheetInfo[]):OoxmlTableDefinition[] {
    const tables:OoxmlTableDefinition[] = [];

    for (const sheet of sheets) {
      const relationshipsName = this.relationshipTarget(sheet.partName);
      if (!this.zip.hasPart(relationshipsName)) continue;
      const relationshipsXml = this.textCodec.decode(this.zip.readPart(relationshipsName));

      for (const relation of this.relationships(relationshipsXml).values()) {
        if (!relation.type.endsWith('/table')) continue;
        const tablePartName = this.resolvePart(sheet.partName, relation.target);
        if (!this.zip.hasPart(tablePartName)) continue;

        try {
          const definition = new OoxmlTablePart(this.zip.readPart(tablePartName), sheet.id).read();
          if (definition) tables.push(definition);
        } catch {
          // Unsupported table metadata is left untouched; dependent formula results fail closed.
        }
      }
    }

    return tables;
  }

  hasPackageReferenceToSheet(name: string): boolean {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?:'${ escaped.replace(/'/g, "''") }'|${ escaped })!`, 'i');
    const parts = this.zip.partNames.filter(part => /\.(?:xml|rels)$/i.test(part));

    for (const part of parts) {
      try {
        if (pattern.test(this.textCodec.decode(this.zip.readPart(part)))) return true;
      } catch {
        return true;
      }
    }

    return false;
  }

  hasExternalPackageReferenceToSheet(name:string):boolean {
    const pattern = this.sheetReferencePattern(name);
    const parts = this.zip.partNames.filter(part => /\.(?:xml|rels)$/i.test(part)
      && part !== this.parts.workbookName && !part.startsWith('xl/worksheets/'));

    for (const part of parts) {
      try {
        if (pattern.test(this.textCodec.decode(this.zip.readPart(part)))) return true;
      }
      catch {
        return true;
      }
    }

    return false;
  }

  hasSheetPartReferenceToSheet(partName:string, name:string):boolean {
    if (!this.zip.hasPart(partName)) return true;

    try {
      return this.sheetReferencePattern(name).test(this.textCodec.decode(this.zip.readPart(partName)));
    }
    catch {
      return true;
    }
  }

  hasDefinedNameReferenceToSheet(sheetId:string, name:string):boolean {
    const originalIndex = this.initialSheets.findIndex(sheet => sheet.id === sheetId);
    const pattern = this.sheetReferencePattern(name);
    const tokenizer = new StreamingXmlTokenizer(this.parts.workbookXml);
    let inDefinedName = false;
    let localScope = false;
    let formula = '';
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'definedName') {
        localScope = originalIndex >= 0 && token.attributes.localSheetId === String(originalIndex);
        formula = '';
        inDefinedName = !token.selfClosing;
        if (token.selfClosing && localScope) return true;
        continue;
      }
      if (inDefinedName && token.kind === 'text') formula += StreamingXmlTokenizer.decodeEntities(token.raw);
      if (inDefinedName && token.kind === 'end' && token.localName === 'definedName') {
        if (localScope || pattern.test(formula)) return true;
        inDefinedName = false;
        localScope = false;
        formula = '';
      }
    }

    return false;
  }

  private relationships(xml: string): Map<string, { target: string; type: string }> {
    const output = new Map<string, { target: string; type: string }>();
    const tokenizer = new StreamingXmlTokenizer(xml);
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind !== 'start' || token.localName !== 'Relationship') continue;
      const id = token.attributes.Id;
      const target = token.attributes.Target;
      const type = token.attributes.Type;

      if (id && target && type) output.set(id, { target, type });
    }

    return output;
  }

  private sheets(xml: string, relationships: Map<string, { target: string; type: string }>): OoxmlSheetInfo[] {
    const output: OoxmlSheetInfo[] = [];
    const tokenizer = new StreamingXmlTokenizer(xml);
    let inSheets = false;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'sheets') inSheets = true;
      if (token.kind === 'end' && token.localName === 'sheets') inSheets = false;
      if (!inSheets || token.kind !== 'start' || token.localName !== 'sheet') continue;
      const name = token.attributes.name;
      const sheetId = token.attributes.sheetId;
      const relationshipId = Object.entries(token.attributes).find(([key]) => key === 'r:id' || key.endsWith(':id'))?.[1];
      const relation = relationshipId ? relationships.get(relationshipId) : undefined;

      if (!name || !sheetId || !relationshipId || !relation) throw new Error('Workbook sheet has a missing relationship');
      if (!relation.type.endsWith('/worksheet') && !relation.type.endsWith('/chartsheet')) throw new Error(`Unsupported workbook sheet relation for ${ name }`);
      const partName = this.resolvePart('xl/workbook.xml', relation.target);

      if (!this.zip.hasPart(partName)) throw new Error(`Workbook sheet part is missing: ${ partName }`);
      output.push({
        id: sheetId, name, sheetId, relationshipId, partName,
        hidden: token.attributes.state === 'hidden' || token.attributes.state === 'veryHidden',
        visibility: token.attributes.state === 'hidden' || token.attributes.state === 'veryHidden' ? token.attributes.state : 'visible',
        readOnly: relation.type.endsWith('/chartsheet'), originalTag: token.raw, isNew: false,
      });
    }

    if (!output.length) throw new Error('OOXML workbook contains no sheets');

    return output;
  }

  private readSharedStrings(bytes: Uint8Array): string[] {
    const xml = this.textCodec.decode(bytes);
    const tokenizer = new StreamingXmlTokenizer(xml);
    const strings: string[] = [];
    let current: string[] | null = null;
    let inText = false;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'si') current = [];
      else if (token.kind === 'end' && token.localName === 'si') {
        if (current) strings.push(StreamingXmlTokenizer.decodeExcelText(current.join('')));
        current = null;
      } else if (current && token.kind === 'start' && token.localName === 't') inText = true;
      else if (current && token.kind === 'end' && token.localName === 't') inText = false;
      else if (current && inText && token.kind === 'text') current.push(StreamingXmlTokenizer.decodeEntities(token.raw));
    }

    return strings;
  }

  private hasPivotRelationship(sheetPart: string): boolean {
    const relationshipPart = this.relationshipTarget(sheetPart);

    if (!this.zip.hasPart(relationshipPart)) return false;
    const xml = this.textCodec.decode(this.zip.readPart(relationshipPart));
    const tokenizer = new StreamingXmlTokenizer(xml);
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'Relationship' && token.attributes.Type?.includes('/pivotTable')) return true;
    }

    return false;
  }

  private findPreservedFeatures(workbookXml: string, sheets: readonly OoxmlSheetInfo[]): Array<{ kind: string; sheet: string | null; detail: string }> {
    const found: Array<{ kind: string; sheet: string | null; detail: string }> = [];
    const known: Array<[RegExp, string]> = [
      [/^xl\/vbaProject\.bin$/i, 'macros'], [/^xl\/pivotTables\//i, 'pivot'], [/^xl\/charts\//i, 'chart'],
      [/^xl\/drawings\//i, 'drawing'], [/^xl\/tables\//i, 'table'], [/^xl\/slicers\//i, 'slicer'],
      [/^xl\/externalLinks\//i, 'external-link'], [/^xl\/customXml\//i, 'custom-xml'],
      [/^xl\/threadedComments\//i, 'threaded-comment'], [/^xl\/comments(?:\/|[^/]+\.xml$)/i, 'comment'],
      [/^xl\/vbaProjectSignature\.bin$/i, 'signature'],
    ];

    for (const partName of this.zip.partNames) {
      for (const [pattern, kind] of known) if (pattern.test(partName)) found.push({ kind, sheet: null, detail: partName });
    }
    if (/<(?:\w+:)?definedName\b/i.test(workbookXml)) found.push({ kind: 'defined-name', sheet: null, detail: 'xl/workbook.xml' });
    for (const sheet of sheets) {
      const xml = this.textCodec.decode(this.zip.readPart(sheet.partName));

      for (const [element, kind] of [['conditionalFormatting', 'conditional-format'], ['dataValidation', 'data-validation']] as const) {
        if (new RegExp(`<(?:(?:\\w+):)?${ element }\\b`, 'i').test(xml)) found.push({ kind, sheet: sheet.name, detail: sheet.partName });
      }
    }

    return found;
  }

  private container(xml: string, localName: string): { openEnd: number; closeStart: number } | null {
    const tokenizer = new StreamingXmlTokenizer(xml);
    let opened: number | null = null;
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === localName && !token.selfClosing) opened = token.end;
      else if (token.kind === 'end' && token.localName === localName && opened !== null) return { openEnd: opened, closeStart: token.start };
    }

    return null;
  }

  private setAttribute(tag: string, name: string, value: string): string {
    const escaped = StreamingXmlTokenizer.escapeAttribute(value);
    const pattern = new RegExp(`(\\s${ name }\\s*=\\s*)([\"'])(.*?)\\2`);

    if (pattern.test(tag)) return tag.replace(pattern, `$1"${ escaped }"`);
    const close = /\s*\/?>$/.exec(tag)?.[0] ?? '>';

    return `${ tag.slice(0, -close.length) } ${ name }="${ escaped }"${ close }`;
  }

  private removeAttribute(tag: string, name: string): string {
    return tag.replace(new RegExp(`\\s${ name }\\s*=\\s*(["']).*?\\1`), '');
  }

  private sheetIndexMapping(sheets: readonly OoxmlSheetInfo[]): Map<number, number> {
    if (!sheets.length) throw new Error('A workbook must keep at least one sheet');
    const originalIds = new Set(this.initialSheets.map(sheet => sheet.relationshipId));
    const currentIndexes = new Map<string, number>();

    for (const [index, sheet] of sheets.entries()) {
      if (currentIndexes.has(sheet.relationshipId)) throw new Error('Workbook sheets contain a duplicate relationship id');
      if (sheet.isNew === originalIds.has(sheet.relationshipId)) throw new Error('Workbook sheet identity does not match its original or newly added state');
      currentIndexes.set(sheet.relationshipId, index);
    }

    const oldToNewIndex = new Map<number, number>();

    for (const [oldIndex, sheet] of this.initialSheets.entries()) {
      const newIndex = currentIndexes.get(sheet.relationshipId);

      if (newIndex !== undefined) oldToNewIndex.set(oldIndex, newIndex);
    }

    return oldToNewIndex;
  }

  private relationshipAttributeName():string {
    const token = new StreamingXmlTokenizer(this.initialSheets[0]?.originalTag ?? '').next();
    const attribute = Object.keys(token?.attributes ?? {}).find(name => name.endsWith(':id'));

    return attribute ?? 'r:id';
  }

  private sheetPositionPatches(oldToNewIndex: ReadonlyMap<number, number>, sheetCount: number): Array<{ start: number; end: number; replacement: string }> {
    if (sheetCount < 1) throw new Error('A workbook must keep at least one sheet');
    const patches: Array<{ start: number; end: number; replacement: string }> = [];
    const tokenizer = new StreamingXmlTokenizer(this.parts.workbookXml);
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind !== 'start') continue;
      let replacement = token.raw;

      if (token.localName === 'definedName' && token.attributes.localSheetId !== undefined) {
        const oldIndex = this.parseSheetIndex(token.attributes.localSheetId, 'definedName localSheetId');
        const newIndex = oldToNewIndex.get(oldIndex);

        if (newIndex === undefined) throw new Error(`Cannot delete sheet ${ this.initialSheets[oldIndex]?.name ?? oldIndex } because a defined name is scoped to it`);
        replacement = this.setAttribute(replacement, 'localSheetId', String(newIndex));
      }
      if (token.localName === 'workbookView') {
        for (const attribute of ['activeTab', 'firstSheet']) {
          const value = token.attributes[attribute];

          // OOXML defaults both view positions to sheet zero; materialize only if it shifts.
          const oldIndex = this.parseSheetIndex(value ?? '0', `workbookView ${ attribute }`);
          const mappedIndex = oldToNewIndex.get(oldIndex);
          const newIndex = mappedIndex ?? Math.min(oldIndex, sheetCount - 1);

          if (value === undefined && newIndex === 0) continue;
          replacement = this.setAttribute(replacement, attribute, String(newIndex));
        }
      }

      if (replacement !== token.raw) patches.push({ start: token.start, end: token.end, replacement });
    }

    return patches;
  }

  private parseSheetIndex(value: string, attribute: string): number {
    if (!/^\d+$/.test(value)) throw new Error(`Workbook contains an invalid ${ attribute }`);
    const index = Number(value);

    if (!Number.isSafeInteger(index) || index >= this.initialSheets.length) throw new Error(`Workbook ${ attribute } is outside the original sheet count`);

    return index;
  }

  private applyPatches(xml: string, patches: Array<{ start: number; end: number; replacement: string }>): string {
    let output = xml;

    for (const patch of patches.sort((left, right) => right.start - left.start)) output = `${ output.slice(0, patch.start) }${ patch.replacement }${ output.slice(patch.end) }`;

    return output;
  }

  private sheetReferencePattern(name:string):RegExp {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const quoted = escaped.replace(/'/g, "''");

    return new RegExp(`(?:'${ quoted }'|${ escaped })!`, 'i');
  }
}
