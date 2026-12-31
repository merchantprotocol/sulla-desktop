// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetEdit, SpreadsheetSaveResult } from '../SpreadsheetContracts';
import { OoxmlWorkbookIndex } from './OoxmlWorkbookIndex';
import { OoxmlChartPackage } from './OoxmlChartPackage';
import { OoxmlZipWriter } from './OoxmlZipWriter';
import type { OoxmlDocumentState } from './OoxmlSpreadsheetDocument';

/** Builds only changed OOXML parts, then delegates raw-entry copying to the ZIP writer. */
export class OoxmlSpreadsheetPackageSaver {
  private readonly originalBytes: Uint8Array;

  constructor(
    private readonly index: OoxmlWorkbookIndex,
    private readonly zip: OoxmlZipWriter,
    private readonly baseState: OoxmlDocumentState,
    bytes: Uint8Array,
    private readonly chartPackage: OoxmlChartPackage,
  ) {
    this.originalBytes = new Uint8Array(bytes);
  }

  save(state: OoxmlDocumentState, edits: readonly SpreadsheetEdit[]): SpreadsheetSaveResult {
    if (!edits.length) return { ok: true, bytes: new Uint8Array(this.originalBytes), unchanged: true };
    let changed = new Map<string, Uint8Array>();
    const removed = new Set<string>();
    const currentIds = new Set(state.sheets.map(sheet => sheet.info.id));

    for (const sheet of state.sheets) {
      // Read-only sheets may carry placeholder worksheet bytes (for example, chartsheets).
      // Leave them out of the changed map so the ZIP writer copies their original records.
      if (sheet.info.readOnly) continue;
      const bytes = sheet.part.write(sheet.overrides, sheet.freeze, sheet.columnWidths);
      const original = this.zip.hasPart(sheet.info.partName) ? this.zip.readPart(sheet.info.partName) : null;

      if (!this.sameBytes(bytes, original)) changed.set(sheet.info.partName, bytes);
    }
    if (state.styles?.changed && this.index.parts.stylesName) {
      changed.set(this.index.parts.stylesName, state.styles.write());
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
        const relationships = this.index.writeRelationships(infos);
        const contentTypes = this.index.writeContentTypes(infos);

        if (!this.sameBytes(relationships, this.index.parts.relationshipsBytes)) changed.set(this.index.parts.relationshipsName, relationships);
        if (!this.sameBytes(contentTypes, this.index.parts.contentTypesBytes)) changed.set(this.index.parts.contentTypesName, contentTypes);
      }
    }
    try {
      if (state.addedCharts.length) {
        try {
          changed = this.chartPackage.writeNewCharts(state.addedCharts, state.sheets.map(sheet => sheet.info), changed);
        }
        catch (error) {
          const edit = [...edits].reverse().find(item => item.op === 'add-chart') ?? edits[edits.length - 1];

          return { ok: false, blocked: [{ edit, reason: error instanceof Error ? error.message : 'Unable to safely write the chart package' }] };
        }
      }
      if (!changed.size && !removed.size) return { ok: true, bytes: new Uint8Array(this.originalBytes), unchanged: true };

      return { ok: true, bytes: this.zip.write(changed, removed), unchanged: false };
    } catch (error) {
      const edit = edits[edits.length - 1];

      return { ok: false, blocked: [{ edit, reason: error instanceof Error ? error.message : 'Unable to safely write OOXML package' }] };
    }
  }

  private workbookChanged(state: OoxmlDocumentState): boolean {
    if (state.sheets.length !== this.baseState.sheets.length) return true;

    return state.sheets.some((sheet, index) => {
      const original = this.baseState.sheets[index];

      return sheet.info.id !== original.info.id || sheet.info.name !== original.info.name
        || sheet.info.sheetId !== original.info.sheetId || sheet.info.relationshipId !== original.info.relationshipId
        || sheet.info.partName !== original.info.partName || sheet.info.hidden !== original.info.hidden;
    });
  }

  private sameBytes(left: Uint8Array, right: Uint8Array | null): boolean {
    return !!right && left.length === right.length && left.every((byte, index) => byte === right[index]);
  }
}
