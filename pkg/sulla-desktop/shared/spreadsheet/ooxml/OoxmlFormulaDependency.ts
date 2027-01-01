// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellAddress, SpreadsheetCell, SpreadsheetEdit } from '../SpreadsheetContracts';
import type { OoxmlDefinedName } from './OoxmlWorkbookIndex';
import type { OoxmlTableDefinition } from './OoxmlTablePart';
import type { OoxmlDocumentState, OoxmlSheetState } from './OoxmlSpreadsheetDocument';

interface OoxmlDefinedNameMatcher {
  token:RegExp;
  qualified?:RegExp;
}

/** Tracks the formula dependency closure used to admit session-local result edits. */
export class OoxmlFormulaDependency {
  /**
   * @param volatileReferencesDepend When true, INDIRECT/OFFSET formulas count as depending on every edit. The
   * stale-cache pass passes false: spreadsheet apps recalculate volatile formulas on open, so their caches stay.
   */
  constructor(private readonly volatileReferencesDepend = true) {}

  isDownstreamOfEdit(
    state:OoxmlDocumentState,
    targetSheet:OoxmlSheetState,
    target:CellAddress,
    prior:readonly SpreadsheetEdit[],
    definedNames:readonly OoxmlDefinedName[] = [],
    tables:readonly OoxmlTableDefinition[] = [],
  ):boolean {
    return this.downstreamFormulaCells(state, prior, definedNames, tables).has(this.identity(targetSheet.info.id, target));
  }

  downstreamFormulaCells(
    state:OoxmlDocumentState,
    prior:readonly SpreadsheetEdit[],
    definedNames:readonly OoxmlDefinedName[] = [],
    tables:readonly OoxmlTableDefinition[] = [],
  ):ReadonlySet<string> {
    const seeds = new Set<string>();

    for (const edit of prior) if (edit.op === 'set-cell' || edit.op === 'set-cell-result') seeds.add(this.identity(edit.sheetId, edit.address));

    return this.formulaCellsDependingOn(state, seeds, definedNames, tables);
  }

  formulaCellsDependingOn(
    state:OoxmlDocumentState,
    seeds:ReadonlySet<string>,
    definedNames:readonly OoxmlDefinedName[] = [],
    tables:readonly OoxmlTableDefinition[] = [],
  ):ReadonlySet<string> {
    const affected = new Set(seeds);
    if (!affected.size) return new Set<string>();
    const definedNameMatchers = this.compileDefinedNameMatchers(state, definedNames);
    let changed = true;

    while (changed) {
      changed = false;
      for (const sheet of state.sheets) {
        for (const cell of this.allCells(sheet)) {
          if (!cell.cell.formula) continue;
          const identity = this.identity(sheet.info.id, cell.address);

          if (affected.has(identity) || !this.referencesAffected(
            cell.cell.formula,
            sheet,
            state,
            affected,
            definedNames,
            tables,
            definedNameMatchers,
            new Set(),
          )) continue;
          affected.add(identity);
          changed = true;
        }
      }
    }

    const formulas = new Set<string>();
    for (const sheet of state.sheets) {
      for (const cell of this.allCells(sheet)) {
        if (cell.cell.formula !== undefined && affected.has(this.identity(sheet.info.id, cell.address))) {
          formulas.add(this.identity(sheet.info.id, cell.address));
        }
      }
    }

    return formulas;
  }

  referencesSheet(state: OoxmlDocumentState, name: string): boolean {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const reference = new RegExp(`(?:'${ escaped.replace(/'/g, "''") }'|${ escaped })!`, 'iu');

    for (const sheet of state.sheets) for (const cell of this.allCells(sheet)) if (cell.cell.formula && reference.test(cell.cell.formula)) return true;

    return false;
  }

  private referencesAffected(
    formula:string,
    formulaSheet:OoxmlSheetState,
    state:OoxmlDocumentState,
    affected:ReadonlySet<string>,
    definedNames:readonly OoxmlDefinedName[],
    tables:readonly OoxmlTableDefinition[],
    definedNameMatchers:ReadonlyMap<OoxmlDefinedName, OoxmlDefinedNameMatcher>,
    resolvingNames:ReadonlySet<string>,
  ):boolean {
    if (this.referencesCellsAffected(formula, formulaSheet, state, affected)) return true;
    if (this.referencesTablesAffected(formula, formulaSheet, affected, tables)) return true;
    if (this.volatileReferencesDepend && /\b(?:INDIRECT|OFFSET)\s*\(/iu.test(this.withoutTextLiterals(formula))) return true;

    const expression = this.withoutTextLiterals(formula);
    for (const name of definedNames) {
      if (!this.referencesName(expression, name, formulaSheet, definedNameMatchers)) continue;
      if (name.localSheetScopeUnknown) return true;
      const identity = `${ name.localSheetId ?? '*' }:${ name.name.toLocaleLowerCase('en-US') }`;
      if (resolvingNames.has(identity)) continue;
      const definitionSheet = name.localSheetId
        ? state.sheets.find(sheet => sheet.info.id === name.localSheetId)
        : formulaSheet;
      if (!definitionSheet) return true;
      const nextNames = new Set(resolvingNames);
      nextNames.add(identity);
      if (this.referencesAffected(name.formula, definitionSheet, state, affected, definedNames, tables, definedNameMatchers, nextNames)) return true;
    }

    return false;
  }

  private referencesCellsAffected(formula:string, formulaSheet:OoxmlSheetState, state:OoxmlDocumentState, affected:ReadonlySet<string>):boolean {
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

  private referencesTablesAffected(
    formula:string,
    formulaSheet:OoxmlSheetState,
    affected:ReadonlySet<string>,
    tables:readonly OoxmlTableDefinition[],
  ):boolean {
    const expression = this.withoutTextLiterals(formula);
    const references = [...expression.matchAll(/([\p{L}_][\p{L}\p{N}_.]*)\s*\[/giu)].map(match => match[1]);
    if (!references.length) return expression.includes('[');

    for (const reference of references) {
      const table = tables.find(item => item.name.toLocaleLowerCase('en-US') === reference.toLocaleLowerCase('en-US'));
      if (!table) return true;
      if (this.rangeContainsAffected(table.sheetId, table.range, affected)) return true;
    }

    // A bare structured reference (for example [@Amount]) is relative to the row's table.
    if (/\[[^\]]+\]/u.test(expression) && references.every(reference => tables.some(table => table.name.toLocaleLowerCase('en-US') === reference.toLocaleLowerCase('en-US')))) {
      const table = tables.find(item => item.sheetId === formulaSheet.info.id);
      if (table && this.rangeContainsAffected(table.sheetId, table.range, affected)) return true;
      if (!table) return true;
    }

    return false;
  }

  private referencesName(
    formula:string,
    name:OoxmlDefinedName,
    formulaSheet:OoxmlSheetState,
    matchers:ReadonlyMap<OoxmlDefinedName, OoxmlDefinedNameMatcher>,
  ):boolean {
    const matcher = matchers.get(name);
    if (!matcher?.token.test(formula)) return false;
    if (name.localSheetScopeUnknown || !name.localSheetId || name.localSheetId === formulaSheet.info.id) return true;

    return matcher.qualified?.test(formula) ?? true;
  }

  private compileDefinedNameMatchers(
    state:OoxmlDocumentState,
    definedNames:readonly OoxmlDefinedName[],
  ):ReadonlyMap<OoxmlDefinedName, OoxmlDefinedNameMatcher> {
    const matchers = new Map<OoxmlDefinedName, OoxmlDefinedNameMatcher>();

    for (const name of definedNames) {
      const token = new RegExp(`(^|[^\\p{L}\\p{N}_.])${ this.escapePattern(name.name) }($|[^\\p{L}\\p{N}_.])`, 'iu');
      const definitionSheet = name.localSheetId ? state.sheets.find(sheet => sheet.info.id === name.localSheetId) : undefined;

      matchers.set(name, {
        token,
        ...(definitionSheet ? {
          qualified:new RegExp(
            `(?:'${ this.escapePattern(definitionSheet.info.name.replace(/'/g, "''")) }'|${ this.escapePattern(definitionSheet.info.name) })!\\s*${ this.escapePattern(name.name) }($|[^\\p{L}\\p{N}_.])`,
            'iu',
          ),
        } : {}),
      });
    }

    return matchers;
  }

  private rangeContainsAffected(sheetId:string, range:{ start:CellAddress; end:CellAddress }, affected:ReadonlySet<string>):boolean {
    for (const identity of affected) {
      const [affectedSheetId, rowText, colText] = identity.split(':');
      const row = Number(rowText);
      const col = Number(colText);
      if (affectedSheetId === sheetId
        && row >= range.start.row && row <= range.end.row
        && col >= range.start.col && col <= range.end.col) return true;
    }

    return false;
  }

  private withoutTextLiterals(formula:string):string {
    return formula.replace(/"(?:[^"]|"")*"/gu, match => ' '.repeat(match.length));
  }

  private escapePattern(value:string):string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
