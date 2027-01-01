// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetEdit, SpreadsheetSaveResult } from '../SpreadsheetContracts';
import { OoxmlWorkbookIndex } from './OoxmlWorkbookIndex';
import { OoxmlChartPackage } from './OoxmlChartPackage';
import { OoxmlZipWriter } from './OoxmlZipWriter';
import { StreamingXmlTokenizer, type XmlToken } from './StreamingXmlTokenizer';
import { XmlTextCodec } from './XmlTextCodec';
import type { OoxmlDocumentState, OoxmlSheetState } from './OoxmlSpreadsheetDocument';

/** Builds only changed OOXML parts, then delegates raw-entry copying to the ZIP writer. */
export class OoxmlSpreadsheetPackageSaver {
  private readonly originalBytes: Uint8Array;
  private readonly textCodec = new XmlTextCodec();

  constructor(
    private readonly index: OoxmlWorkbookIndex,
    private readonly zip: OoxmlZipWriter,
    private readonly baseState: OoxmlDocumentState,
    bytes: Uint8Array,
    private readonly chartPackage: OoxmlChartPackage,
  ) {
    this.originalBytes = new Uint8Array(bytes);
  }

  save(
    state:OoxmlDocumentState,
    edits:readonly SpreadsheetEdit[],
    staleFormulaCells:ReadonlySet<string>,
  ):SpreadsheetSaveResult {
    if (!edits.length) return { ok: true, bytes: new Uint8Array(this.originalBytes), unchanged: true };
    let changed = new Map<string, Uint8Array>();
    const removed = new Set<string>();
    const currentIds = new Set(state.sheets.map(sheet => sheet.info.id));
    const includeStyles = Boolean(state.styles?.changed && !this.index.parts.stylesName);
    const staleFormulaRefsBySheet = this.formulaRefsBySheet(state, staleFormulaCells);

    try {
      for (const sheet of state.sheets) {
        // Read-only sheets may carry placeholder worksheet bytes (for example, chartsheets).
        // Leave them out of the changed map so the ZIP writer copies their original records.
        if (sheet.info.readOnly) continue;
        const bytes = sheet.part.write(
          sheet.overrides,
          sheet.freeze,
          sheet.columnWidths,
          sheet.mergeChanged ? sheet.mergeRanges : undefined,
          sheet.columnHidden,
          staleFormulaRefsBySheet.get(sheet.info.id) ?? new Set<string>(),
        );
        const original = this.zip.hasPart(sheet.info.partName) ? this.zip.readPart(sheet.info.partName) : null;

        if (!this.sameBytes(bytes, original)) changed.set(sheet.info.partName, bytes);
      }
      if (state.styles?.changed) {
        const stylesName = this.index.parts.stylesName ?? 'xl/styles.xml';

        changed.set(stylesName, state.styles.write());
        if (includeStyles) {
          const sheets = state.sheets.map(sheet => sheet.info);

          changed.set(this.index.parts.relationshipsName, this.index.writeRelationships(sheets, includeStyles));
          changed.set(this.index.parts.contentTypesName, this.index.writeContentTypes(sheets, includeStyles));
        }
      }
      for (const initial of this.baseState.sheets) {
        if (currentIds.has(initial.info.id)) continue;
        removed.add(initial.info.partName);
        const relationPart = this.index.relationshipTarget(initial.info.partName);

        if (this.zip.hasPart(relationPart)) removed.add(relationPart);
      }
      if (state.workbookChanged && this.workbookChanged(state)) {
        const infos = state.sheets.map(sheet => sheet.info);
        const workbook = this.index.writeWorkbook(infos);

        if (!this.sameBytes(workbook, this.index.parts.workbookBytes)) changed.set(this.index.parts.workbookName, workbook);
        if (state.structureChanged) {
          const relationships = this.index.writeRelationships(infos, includeStyles);
          const contentTypes = this.index.writeContentTypes(infos, includeStyles);

          if (!this.sameBytes(relationships, this.index.parts.relationshipsBytes)) changed.set(this.index.parts.relationshipsName, relationships);
          if (!this.sameBytes(contentTypes, this.index.parts.contentTypesBytes)) changed.set(this.index.parts.contentTypesName, contentTypes);
        }
      }
      const formulasChanged = this.hasFormulaChanges(state);
      const fullCalculationRequired = state.fullCalcOnLoadRequired || staleFormulaCells.size > 0 || formulasChanged;

      if (fullCalculationRequired) {
        const currentWorkbook = changed.get(this.index.parts.workbookName) ?? this.index.parts.workbookBytes;
        const workbook = this.index.writeFullCalcOnLoad(currentWorkbook);

        if (!this.sameBytes(workbook, this.index.parts.workbookBytes)) changed.set(this.index.parts.workbookName, workbook);
      }
      if (state.addedCharts.length) {
        try {
          changed = this.chartPackage.writeNewCharts(state.addedCharts, state.sheets.map(sheet => sheet.info), changed);
        }
        catch (error) {
          const edit = [...edits].reverse().find(item => item.op === 'add-chart') ?? edits[edits.length - 1];

          return { ok: false, blocked: [{ edit, reason: error instanceof Error ? error.message : 'Unable to safely write the chart package' }] };
        }
      }
      if (this.hasDeletedSheet(currentIds) || formulasChanged || fullCalculationRequired) this.removeCalcChain(changed, removed);
      if (!changed.size && !removed.size) return { ok: true, bytes: new Uint8Array(this.originalBytes), unchanged: true };

      return { ok: true, bytes: this.zip.write(changed, removed), unchanged: false };
    } catch (error) {
      const edit = edits[edits.length - 1];

      return { ok: false, blocked: [{ edit, reason: error instanceof Error ? error.message : 'Unable to safely write OOXML package' }] };
    }
  }

  private hasDeletedSheet(currentIds: ReadonlySet<string>): boolean {
    return this.baseState.sheets.some(sheet => !currentIds.has(sheet.info.id));
  }

  private formulaRefsBySheet(
    state:OoxmlDocumentState,
    formulaCells:ReadonlySet<string>,
  ):ReadonlyMap<string, ReadonlySet<string>> {
    const sheets = new Map<string, OoxmlSheetState>(state.sheets.map(sheet => [sheet.info.id, sheet] as const));
    const refs = new Map<string, Set<string>>();

    for (const identity of formulaCells) {
      const [sheetId, rowText, columnText] = identity.split(':');
      const sheet = sheets.get(sheetId ?? '');
      const row = Number(rowText);
      const col = Number(columnText);

      if (!sheet || !Number.isInteger(row) || !Number.isInteger(col)) continue;
      let sheetRefs = refs.get(sheetId ?? '');

      if (!sheetRefs) {
        sheetRefs = new Set<string>();
        refs.set(sheetId ?? '', sheetRefs);
      }
      sheetRefs.add(sheet.part.ref({ row, col }));
    }

    return refs;
  }

  private hasFormulaChanges(state: OoxmlDocumentState): boolean {
    for (const original of this.baseState.sheets) {
      const current = state.sheets.find(sheet => sheet.info.id === original.info.id);

      if (!current) continue;
      const before = this.formulaCells(original);
      const after = this.formulaCells(current);

      if (before.size !== after.size) return true;
      for (const [key, formula] of before) if (after.get(key) !== formula) return true;
    }
    for (const sheet of state.sheets) {
      if (this.baseState.sheets.some(original => original.info.id === sheet.info.id)) continue;
      if (this.formulaCells(sheet).size) return true;
    }

    return false;
  }

  private formulaCells(sheet: OoxmlSheetState): Map<string, string> {
    const formulas = new Map<string, string>();

    for (const node of sheet.part.cells.values()) {
      if (node.cell.formula !== undefined) formulas.set(sheet.part.cellKey(node.address), node.cell.formula);
    }
    for (const [key, cell] of sheet.overrides) {
      if (cell?.formula !== undefined) formulas.set(key, cell.formula);
      else formulas.delete(key);
    }

    return formulas;
  }

  private removeCalcChain(changed: Map<string, Uint8Array>, removed: Set<string>): void {
    const calcChainPart = 'xl/calcChain.xml';
    removed.add(calcChainPart);

    const relationshipsName = this.index.parts.relationshipsName;
    const relationshipsBytes = changed.get(relationshipsName) ?? this.index.parts.relationshipsBytes;
    const relationshipsXml = this.textCodec.decode(relationshipsBytes);
    const relationshipPatches = this.matchingElementPatches(relationshipsXml, 'Relationship', attributes => {
      const target = attributes.Target;

      return attributes.Type?.endsWith('/calcChain') === true
        || (!!target && this.index.resolvePart(this.index.parts.workbookName, target) === calcChainPart);
    });

    if (relationshipPatches.length) {
      changed.set(relationshipsName, this.index.encodeXml(this.applyPatches(relationshipsXml, relationshipPatches), relationshipsBytes));
    }

    const contentTypesName = this.index.parts.contentTypesName;
    const contentTypesBytes = changed.get(contentTypesName) ?? this.index.parts.contentTypesBytes;
    const contentTypesXml = this.textCodec.decode(contentTypesBytes);
    const contentTypePatches = this.matchingElementPatches(contentTypesXml, 'Override', attributes =>
      attributes.PartName?.replace(/^\//, '') === calcChainPart);

    if (contentTypePatches.length) {
      changed.set(contentTypesName, this.index.encodeXml(this.applyPatches(contentTypesXml, contentTypePatches), contentTypesBytes));
    }
  }

  private matchingElementPatches(
    xml: string,
    localName: string,
    matches: (attributes: Readonly<Record<string, string>>) => boolean,
  ): Array<{ start: number; end: number; replacement: string }> {
    const patches: Array<{ start: number; end: number; replacement: string }> = [];
    const tokenizer = new StreamingXmlTokenizer(xml);
    let token: XmlToken | null;

    while ((token = tokenizer.next())) {
      if (token.kind !== 'start' || token.localName !== localName || !matches(token.attributes)) continue;
      patches.push({ start: token.start, end: this.elementEnd(xml, token), replacement: '' });
    }

    return patches;
  }

  private elementEnd(xml: string, opening: XmlToken): number {
    if (opening.selfClosing) return opening.end;
    let depth = 1;
    const tokenizer = new StreamingXmlTokenizer(xml.slice(opening.end));
    let token: XmlToken | null;

    while ((token = tokenizer.next())) {
      if (token.name !== opening.name) continue;
      if (token.kind === 'start' && !token.selfClosing) depth++;
      else if (token.kind === 'end' && --depth === 0) return opening.end + token.end;
    }

    throw new Error(`OOXML ${ opening.name } element is missing its closing tag`);
  }

  private applyPatches(xml: string, patches: Array<{ start: number; end: number; replacement: string }>): string {
    let output = xml;

    for (const patch of patches.sort((left, right) => right.start - left.start)) {
      output = `${ output.slice(0, patch.start) }${ patch.replacement }${ output.slice(patch.end) }`;
    }

    return output;
  }

  private workbookChanged(state: OoxmlDocumentState): boolean {
    if (state.sheets.length !== this.baseState.sheets.length) return true;

    return state.sheets.some((sheet, index) => {
      const original = this.baseState.sheets[index];

      return sheet.info.id !== original.info.id || sheet.info.name !== original.info.name
        || sheet.info.sheetId !== original.info.sheetId || sheet.info.relationshipId !== original.info.relationshipId
        || sheet.info.partName !== original.info.partName || sheet.info.hidden !== original.info.hidden
        || sheet.info.visibility !== original.info.visibility;
    });
  }

  private sameBytes(left: Uint8Array, right: Uint8Array | null): boolean {
    return !!right && left.length === right.length && left.every((byte, index) => byte === right[index]);
  }
}
