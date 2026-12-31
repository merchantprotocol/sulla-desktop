// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetEdit } from '../SpreadsheetContracts';

export type OoxmlStructuralEdit = Extract<SpreadsheetEdit, { op:'insert-rows' | 'delete-rows' | 'insert-cols' | 'delete-cols' }>;

export interface OoxmlFormulaReferenceResult {
  formula:string;
  blocked?:string;
}

/** Rewrites A1 references affected by a row or column insertion/deletion. */
export class OoxmlFormulaReferenceMapper {
  rewrite(
    formula:string,
    formulaSheetName:string,
    targetSheetName:string,
    edit:OoxmlStructuralEdit,
  ):OoxmlFormulaReferenceResult {
    const foldedTarget = targetSheetName.toLocaleLowerCase('en-US');
    const affectsCurrentSheet = formulaSheetName.toLocaleLowerCase('en-US') === foldedTarget;

    if (this.hasWholeAxisReference(formula) && (affectsCurrentSheet || this.hasSheetQualifier(formula, targetSheetName))) {
      return { formula, blocked:'A formula uses whole-row or whole-column references that cannot be shifted safely.' };
    }
    let output = '';
    let cursor = 0;
    let rangeSheetName:string | null = null;

    while (cursor < formula.length) {
      const char = formula[cursor];

      if (char === '"') {
        const end = this.stringEnd(formula, cursor);

        output += formula.slice(cursor, end);
        cursor = end;
        continue;
      }
      if (char === '[') {
        const end = formula.indexOf(']', cursor + 1);

        if (end < 0) return { formula, blocked:'A formula has an unmatched bracketed reference that cannot be shifted safely.' };
        output += formula.slice(cursor, end + 1);
        cursor = end + 1;
        continue;
      }

      const quotedQualifier = char === '\'' ? this.quotedQualifier(formula, cursor) : null;
      const qualifier = quotedQualifier ?? this.unquotedQualifier(formula, cursor);

      if (qualifier) {
        if (formula[cursor - 1] === ':' || qualifier.name.includes(':')) {
          return { formula, blocked:'A formula uses a 3-D sheet reference that cannot be shifted safely.' };
        }
        const external = formula.slice(0, cursor).lastIndexOf(']') > formula.slice(0, cursor).lastIndexOf('!');
        const reference = this.readReference(formula, qualifier.end);

        if (!reference) {
          output += formula.slice(cursor, qualifier.end);
          cursor = qualifier.end;
          continue;
        }
        const original = formula.slice(cursor, reference.end);

        if (external || qualifier.name.toLocaleLowerCase('en-US') !== foldedTarget) {
          output += original;
          rangeSheetName = formula[reference.end] === ':' ? qualifier.name : null;
          cursor = reference.end;
          continue;
        }
        const shifted = this.shiftReference(reference, edit);

        if (shifted.blocked) return { formula, blocked:shifted.blocked };
        if (shifted.reference === '#REF!' && this.isRangeEndpoint(formula, qualifier.end, reference.end)) {
          return { formula, blocked:'Deleting this cell would invalidate a formula range endpoint, so the structural edit was refused.' };
        }
        output += `${ formula.slice(cursor, qualifier.end) }${ shifted.reference }`;
        rangeSheetName = this.nextNonWhitespaceCharacter(formula, reference.end) === ':' ? qualifier.name : null;
        cursor = reference.end;
        continue;
      }

      const reference = this.readReference(formula, cursor);

      if (!reference) {
        output += char;
        if (rangeSheetName && char !== ':' && char !== '$' && !/[A-Za-z\s]/.test(char)) rangeSheetName = null;
        cursor++;
        continue;
      }
      const original = formula.slice(cursor, reference.end);
      const referenceSheetName = rangeSheetName ?? formulaSheetName;
      const affectsTargetSheet = referenceSheetName.toLocaleLowerCase('en-US') === foldedTarget;

      if (!affectsTargetSheet) {
        output += original;
        rangeSheetName = this.nextNonWhitespaceCharacter(formula, reference.end) === ':' ? referenceSheetName : null;
        cursor = reference.end;
        continue;
      }
      const shifted = this.shiftReference(reference, edit);

      if (shifted.blocked) return { formula, blocked:shifted.blocked };
      if (shifted.reference === '#REF!' && this.isRangeEndpoint(formula, cursor, reference.end)) {
        return { formula, blocked:'Deleting this cell would invalidate a formula range endpoint, so the structural edit was refused.' };
      }
      output += shifted.reference;
      rangeSheetName = this.nextNonWhitespaceCharacter(formula, reference.end) === ':' ? referenceSheetName : null;
      cursor = reference.end;
    }

    return { formula:output };
  }

  private shiftReference(
    reference:CellReference,
    edit:OoxmlStructuralEdit,
  ):{ reference:string; blocked?:string } {
    const rowOperation = edit.op.endsWith('rows');
    const originalIndex = rowOperation ? reference.row : reference.col;
    const firstAffected = edit.index;
    const lastDeleted = edit.index + edit.count - 1;
    let nextIndex = originalIndex;

    if (edit.op.startsWith('insert-')) {
      if (originalIndex >= firstAffected) nextIndex += edit.count;
    } else if (originalIndex >= firstAffected && originalIndex <= lastDeleted) {
      return { reference:'#REF!' };
    } else if (originalIndex > lastDeleted) nextIndex -= edit.count;

    if (rowOperation && (nextIndex < 0 || nextIndex >= 1_048_576)) {
      return { reference:'', blocked:'A formula reference would move outside Excel’s row limit.' };
    }
    if (!rowOperation && (nextIndex < 0 || nextIndex >= 16_384)) {
      return { reference:'', blocked:'A formula reference would move outside Excel’s column limit.' };
    }
    const col = rowOperation ? reference.col : nextIndex;
    const row = rowOperation ? nextIndex : reference.row;

    return {
      reference:`${ reference.colAbsolute ? '$' : '' }${ this.columnName(col) }${ reference.rowAbsolute ? '$' : '' }${ row + 1 }`,
    };
  }

  private readReference(formula:string, start:number):CellReference | null {
    if (start > 0 && /[A-Za-z0-9_.]/.test(formula[start - 1])) return null;
    const match = /^\$?([A-Za-z]{1,3})\$?(\d+)/.exec(formula.slice(start));

    if (!match) return null;
    const end = start + match[0].length;
    const next = formula[end];

    if (next && /[A-Za-z0-9_.]/.test(next)) return null;
    let lookahead = end;

    while (lookahead < formula.length && /\s/.test(formula[lookahead])) lookahead++;
    if (formula[lookahead] === '(') return null;
    const col = this.columnIndex(match[1]);
    const row = Number(match[2]) - 1;

    if (!Number.isInteger(row) || row < 0 || row >= 1_048_576 || col < 0 || col >= 16_384) return null;
    const columnAbsolute = match[0].startsWith('$');
    const rowAbsolute = /^\$?[A-Za-z]{1,3}\$/.test(match[0]);

    return { col, row, colAbsolute:columnAbsolute, rowAbsolute, end };
  }

  private quotedQualifier(formula:string, start:number):{ name:string; end:number } | null {
    let name = '';
    let cursor = start + 1;

    while (cursor < formula.length) {
      if (formula[cursor] !== '\'') {
        name += formula[cursor++];
        continue;
      }
      if (formula[cursor + 1] === '\'') {
        name += '\'';
        cursor += 2;
        continue;
      }
      if (formula[cursor + 1] === '!') return { name, end:cursor + 2 };
      return null;
    }

    return null;
  }

  private unquotedQualifier(formula:string, start:number):{ name:string; end:number } | null {
    if (!/[A-Za-z_]/.test(formula[start] ?? '')) return null;
    let end = start;

    while (end < formula.length && /[A-Za-z0-9_.]/.test(formula[end])) end++;
    if (formula[end] !== '!') return null;

    return { name:formula.slice(start, end), end:end + 1 };
  }

  private stringEnd(formula:string, start:number):number {
    let cursor = start + 1;

    while (cursor < formula.length) {
      if (formula[cursor] !== '"') {
        cursor++;
        continue;
      }
      if (formula[cursor + 1] === '"') {
        cursor += 2;
        continue;
      }

      return cursor + 1;
    }

    return formula.length;
  }

  private hasWholeAxisReference(formula:string):boolean {
    return /(?:^|[=(,:+\-*/!])\$?[A-Z]{1,3}:\$?[A-Z]{1,3}(?=$|[),:+\-*/!])/i.test(formula)
      || /(?:^|[=(,:+\-*/!])\$?\d+:\$?\d+(?=$|[),:+\-*/!])/.test(formula);
  }

  private isRangeEndpoint(formula:string, start:number, end:number):boolean {
    return formula.slice(0, start).trimEnd().endsWith(':') || formula.slice(end).trimStart().startsWith(':');
  }

  private nextNonWhitespaceCharacter(formula:string, start:number):string | undefined {
    let cursor = start;

    while (cursor < formula.length && /\s/.test(formula[cursor])) cursor++;
    return formula[cursor];
  }

  private hasSheetQualifier(formula:string, sheetName:string):boolean {
    const escaped = sheetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const quoted = escaped.replace(/'/g, "''");

    return new RegExp(`(?:'${ quoted }'|${ escaped })!`, 'i').test(formula);
  }

  private columnIndex(name:string):number {
    return [...name.toUpperCase()].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;
  }

  private columnName(index:number):string {
    let value = index + 1;
    let name = '';

    while (value > 0) {
      const digit = (value - 1) % 26;

      name = String.fromCharCode(65 + digit) + name;
      value = Math.floor((value - 1) / 26);
    }

    return name;
  }
}

interface CellReference {
  col:number;
  row:number;
  colAbsolute:boolean;
  rowAbsolute:boolean;
  end:number;
}
