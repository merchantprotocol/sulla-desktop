// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellAddress, SpreadsheetCell, SpreadsheetEdit } from '../SpreadsheetContracts';
import type { OoxmlDocumentState, OoxmlSheetState } from './OoxmlSpreadsheetDocument';

/** Tracks the formula dependency closure used to admit session-local result edits. */
export class OoxmlFormulaDependency {
  isDownstreamOfEdit(state: OoxmlDocumentState, targetSheet: OoxmlSheetState, target: CellAddress, prior: readonly SpreadsheetEdit[]): boolean {
    const affected = new Set<string>();

    for (const edit of prior) if (edit.op === 'set-cell' || edit.op === 'set-cell-result') affected.add(this.identity(edit.sheetId, edit.address));
    if (!affected.size) return false;
    let changed = true;

    while (changed) {
      changed = false;
      for (const sheet of state.sheets) {
        for (const cell of this.allCells(sheet)) {
          if (!cell.cell.formula) continue;
          const identity = this.identity(sheet.info.id, cell.address);

          if (affected.has(identity) || !this.referencesAffected(cell.cell.formula, sheet, state, affected)) continue;
          affected.add(identity);
          changed = true;
        }
      }
    }

    return affected.has(this.identity(targetSheet.info.id, target));
  }

  referencesSheet(state: OoxmlDocumentState, name: string): boolean {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const reference = new RegExp(`(?:'${ escaped.replace(/'/g, "''") }'|${ escaped })!`, 'iu');

    for (const sheet of state.sheets) for (const cell of this.allCells(sheet)) if (cell.cell.formula && reference.test(cell.cell.formula)) return true;

    return false;
  }

  private referencesAffected(formula: string, formulaSheet: OoxmlSheetState, state: OoxmlDocumentState, affected: ReadonlySet<string>): boolean {
    const pattern = /(?:(?:'((?:[^']|'')+)'|([\p{L}_][\p{L}\p{N}_.]*))!)?\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?/giu;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(formula))) {
      const sheetName = (match[1]?.replace(/''/g, "'") ?? match[2])?.trim();
      const sheet = sheetName ? state.sheets.find(item => item.info.name.toLocaleLowerCase('en-US') === sheetName.toLocaleLowerCase('en-US')) : formulaSheet;

      if (!sheet) continue;
      const start = this.addressFromLetters(match[3], Number(match[4]));
      const end = match[5] ? this.addressFromLetters(match[5], Number(match[6])) : start;
      const minRow = Math.min(start.row, end.row);
      const maxRow = Math.max(start.row, end.row);
      const minCol = Math.min(start.col, end.col);
      const maxCol = Math.max(start.col, end.col);

      for (const identity of affected) {
        const [sheetId, rowText, colText] = identity.split(':');
        const row = Number(rowText);
        const col = Number(colText);

        if (sheetId === sheet.info.id && row >= minRow && row <= maxRow && col >= minCol && col <= maxCol) return true;
      }
    }

    return false;
  }

  private allCells(sheet: OoxmlSheetState): Array<{ address: CellAddress; cell: SpreadsheetCell }> {
    const cells = new Map<string, { address: CellAddress; cell: SpreadsheetCell }>();

    for (const node of sheet.part.cells.values()) cells.set(sheet.part.cellKey(node.address), { address: node.address, cell: node.cell });
    for (const [key, cell] of sheet.overrides) {
      if (!cell) cells.delete(key);
      else cells.set(key, { address: this.addressFromKey(key), cell });
    }

    return [...cells.values()];
  }

  private addressFromKey(key: string): CellAddress {
    const [row, col] = key.split(':').map(Number);

    return { row, col };
  }

  private addressFromLetters(letters: string, row: number): CellAddress {
    const col = [...letters.toUpperCase()].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;

    return { row: row - 1, col };
  }

  private identity(sheetId: string, address: CellAddress): string {
    return `${ sheetId }:${ address.row }:${ address.col }`;
  }
}
