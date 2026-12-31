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
  rewriteForRowSort(
    formula:string,
    formulaSheetName:string,
    targetSheetName:string,
    firstRow:number,
    lastRow:number,
    mappedRows:ReadonlyMap<number, number>,
    sheetNames:readonly string[] = [],
  ):OoxmlFormulaReferenceResult {
    const workbookSheetNames = sheetNames.length ? sheetNames : [formulaSheetName, targetSheetName];
    const output:string[] = [];
    let cursor = 0;
    let rangeSheetName:string | null = null;

    while (cursor < formula.length) {
      const char = formula[cursor];

      if (char === '"') {
        const end = this.stringEnd(formula, cursor);

        output.push(formula.slice(cursor, end));
        cursor = end;
        continue;
      }
      if (char === '[') {
        const end = formula.indexOf(']', cursor + 1);

        if (end < 0) return { formula, blocked:'A formula has an unmatched bracketed reference that cannot be sorted safely.' };
        output.push(formula.slice(cursor, end + 1));
        cursor = end + 1;
        continue;
      }

      const quoted = char === '\'' ? this.quotedQualifier(formula, cursor) : null;
      const qualifier = quoted ?? this.unquotedQualifier(formula, cursor);

      if (qualifier) {
        if (formula[cursor - 1] === ':' || qualifier.name.includes(':')) {
          return { formula, blocked:'A formula uses a 3-D sheet reference that cannot be sorted safely.' };
        }
        const external = formula.slice(0, cursor).lastIndexOf(']') > formula.slice(0, cursor).lastIndexOf('!');
        const reference = this.readReference(formula, qualifier.end);

        if (!reference) {
          output.push(formula.slice(cursor, qualifier.end));
          cursor = qualifier.end;
          continue;
        }
        const qualifierSheetName = this.resolveSheetName(qualifier.name, workbookSheetNames);
        const isTarget = !external && qualifierSheetName !== null
          && this.sheetNamesMatch(qualifierSheetName, targetSheetName, workbookSheetNames);
        const next = this.readRangeEndpoint(formula, reference.end);

        if (isTarget && next) {
          const secondSheet = next.qualifier ? this.resolveSheetName(next.qualifier.name, workbookSheetNames) : qualifierSheetName;

          if (next.qualifier?.name.includes(':')) return { formula, blocked:'A formula uses a 3-D sheet reference that cannot be sorted safely.' };
          if (secondSheet === null || !this.sheetNamesMatch(secondSheet, targetSheetName, workbookSheetNames)) {
            return { formula, blocked:'A cross-sheet formula range intersects the rows being sorted and cannot be kept correct.' };
          }
          if (this.sheetNamesMatch(secondSheet, targetSheetName, workbookSheetNames) && !next.external) {
            const rows = this.sortedRangeRows(reference.row, next.reference.row, firstRow, lastRow, mappedRows);

            if (!rows) return { formula, blocked:'A formula range would become non-contiguous after sorting and cannot be kept correct.' };
            output.push(formula.slice(cursor, qualifier.end));
            output.push(this.referenceWithRow(formula, qualifier.end, reference, rows.start));
            output.push(formula.slice(reference.end, next.reference.start));
            output.push(this.referenceWithRow(formula, next.reference.start, next.reference, rows.end));
            cursor = next.reference.end;
            rangeSheetName = null;
            continue;
          }
        }
        output.push(formula.slice(cursor, qualifier.end));
        output.push(isTarget ? this.referenceWithRow(formula, qualifier.end, reference, this.mapRow(reference.row, firstRow, lastRow, mappedRows)) : formula.slice(qualifier.end, reference.end));
        rangeSheetName = formula[reference.end] === ':' ? qualifierSheetName ?? qualifier.name : null;
        cursor = reference.end;
        continue;
      }

      const reference = this.readReference(formula, cursor);

      if (!reference) {
        output.push(char);
        if (rangeSheetName && char !== ':' && char !== '$' && !/[A-Za-z\s]/.test(char)) rangeSheetName = null;
        cursor++;
        continue;
      }
      const referenceSheet = rangeSheetName ?? formulaSheetName;
      const isTarget = this.sheetNamesMatch(referenceSheet, targetSheetName, workbookSheetNames);
      const next = this.readRangeEndpoint(formula, reference.end);

      if (isTarget && next) {
        const secondSheet = next.qualifier ? this.resolveSheetName(next.qualifier.name, workbookSheetNames) : referenceSheet;

        if (next.qualifier?.name.includes(':')) return { formula, blocked:'A formula uses a 3-D sheet reference that cannot be sorted safely.' };
        if (secondSheet === null || !this.sheetNamesMatch(secondSheet, targetSheetName, workbookSheetNames)) {
          return { formula, blocked:'A cross-sheet formula range intersects the rows being sorted and cannot be kept correct.' };
        }
        if (this.sheetNamesMatch(secondSheet, targetSheetName, workbookSheetNames) && !next.external) {
          const rows = this.sortedRangeRows(reference.row, next.reference.row, firstRow, lastRow, mappedRows);

          if (!rows) return { formula, blocked:'A formula range would become non-contiguous after sorting and cannot be kept correct.' };
          output.push(this.referenceWithRow(formula, cursor, reference, rows.start));
          output.push(formula.slice(reference.end, next.reference.start));
          output.push(this.referenceWithRow(formula, next.reference.start, next.reference, rows.end));
          cursor = next.reference.end;
          rangeSheetName = null;
          continue;
        }
      }
      output.push(isTarget ? this.referenceWithRow(formula, cursor, reference, this.mapRow(reference.row, firstRow, lastRow, mappedRows)) : formula.slice(cursor, reference.end));
      rangeSheetName = this.nextNonWhitespaceCharacter(formula, reference.end) === ':' ? referenceSheet : null;
      cursor = reference.end;
    }

    return { formula:output.join('') };
  }

  rewrite(
    formula:string,
    formulaSheetName:string,
    targetSheetName:string,
    edit:OoxmlStructuralEdit,
    sheetNames:readonly string[] = [],
  ):OoxmlFormulaReferenceResult {
    const workbookSheetNames = sheetNames.length ? sheetNames : [formulaSheetName, targetSheetName];
    const affectsCurrentSheet = this.sheetNamesMatch(formulaSheetName, targetSheetName, workbookSheetNames);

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

        const qualifierSheetName = this.resolveSheetName(qualifier.name, workbookSheetNames);

        if (external || qualifierSheetName === null || !this.sheetNamesMatch(qualifierSheetName, targetSheetName, workbookSheetNames)) {
          output += original;
          rangeSheetName = formula[reference.end] === ':' ? qualifierSheetName ?? qualifier.name : null;
          cursor = reference.end;
          continue;
        }
        const shifted = this.shiftReference(reference, edit);

        if (shifted.blocked) return { formula, blocked:shifted.blocked };
        if (shifted.reference === '#REF!' && this.isRangeEndpoint(formula, qualifier.end, reference.end)) {
          return { formula, blocked:'Deleting this cell would invalidate a formula range endpoint, so the structural edit was refused.' };
        }
        output += `${ formula.slice(cursor, qualifier.end) }${ shifted.reference }`;
        rangeSheetName = this.nextNonWhitespaceCharacter(formula, reference.end) === ':' ? qualifierSheetName : null;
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
      const affectsTargetSheet = this.sheetNamesMatch(referenceSheetName, targetSheetName, workbookSheetNames);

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

  private readRangeEndpoint(formula:string, firstEnd:number):RangeEndpoint | null {
    let colon = firstEnd;

    while (colon < formula.length && /\s/.test(formula[colon])) colon++;
    if (formula[colon] !== ':') return null;
    let start = colon + 1;

    while (start < formula.length && /\s/.test(formula[start])) start++;
    const char = formula[start];
    const quoted = char === '\'' ? this.quotedQualifier(formula, start) : null;
    const qualifier = quoted ?? this.unquotedQualifier(formula, start);
    const reference = this.readReference(formula, qualifier?.end ?? start);

    if (!reference) return null;
    const external = !!qualifier && formula.slice(0, start).lastIndexOf(']') > formula.slice(0, start).lastIndexOf('!');

    return { reference:{ ...reference, start:qualifier?.end ?? start }, qualifier, external };
  }

  private sortedRangeRows(
    first:number,
    last:number,
    firstAffected:number,
    lastAffected:number,
    mappedRows:ReadonlyMap<number, number>,
  ):{ start:number; end:number } | null {
    const low = Math.min(first, last);
    const high = Math.max(first, last);
    const mapped:number[] = [];
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;

    for (let row = low; row <= high; row++) {
      const mappedRow = this.mapRow(row, firstAffected, lastAffected, mappedRows);

      mapped.push(mappedRow);
      min = Math.min(min, mappedRow);
      max = Math.max(max, mappedRow);
    }
    const unique = new Set(mapped);

    if (unique.size !== mapped.length || max - min + 1 !== mapped.length) return null;

    return first <= last ? { start:min, end:max } : { start:max, end:min };
  }

  private mapRow(row:number, first:number, last:number, mappedRows:ReadonlyMap<number, number>):number {
    return row >= first && row <= last ? (mappedRows.get(row) ?? row) : row;
  }

  private referenceWithRow(formula:string, start:number, reference:CellReference, row:number):string {
    if (reference.row === row) return formula.slice(start, reference.end);
    const text = formula.slice(start, reference.end);
    const digits = String(reference.row + 1);
    const index = text.length - digits.length;

    return `${ text.slice(0, index) }${ row + 1 }`;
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
    const match = /^[\p{L}_][\p{L}\p{N}_.]*/u.exec(formula.slice(start));

    if (!match) return null;
    const end = start + match[0].length;
    if (formula[end] !== '!') return null;

    return { name:match[0], end:end + 1 };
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

    return new RegExp(`(?:'${ quoted }'|${ escaped })!`, 'iu').test(formula);
  }

  private resolveSheetName(name:string, sheetNames:readonly string[]):string | null {
    if (!sheetNames.length) return name;
    const folded = name.toLocaleLowerCase('en-US');

    return sheetNames.find((sheetName:string) => sheetName.toLocaleLowerCase('en-US') === folded) ?? null;
  }

  private sheetNamesMatch(left:string, right:string, sheetNames:readonly string[]):boolean {
    const resolvedLeft = this.resolveSheetName(left, sheetNames);
    const resolvedRight = this.resolveSheetName(right, sheetNames);

    return resolvedLeft !== null && resolvedRight !== null
      && resolvedLeft.toLocaleLowerCase('en-US') === resolvedRight.toLocaleLowerCase('en-US');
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

interface RangeEndpoint {
  reference:CellReference & { start:number };
  qualifier:{ name:string; end:number } | null;
  external:boolean;
}
