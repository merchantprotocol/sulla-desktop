// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Maps the modern function names users type to the prefixes Excel stores in OOXML. */
export class FormulaTextMapper {
  private readonly storedPrefixes = new Map<string, string>([
    ['XLOOKUP', '_xlfn.'], ['XMATCH', '_xlfn.'], ['LET', '_xlfn.'], ['LAMBDA', '_xlfn.'],
    ['IFS', '_xlfn.'], ['SWITCH', '_xlfn.'], ['CONCAT', '_xlfn.'], ['TEXTJOIN', '_xlfn.'], ['SINGLE', '_xlfn.'],
    ['FILTER', '_xlfn._xlws.'], ['SORT', '_xlfn._xlws.'], ['SORTBY', '_xlfn._xlws.'],
    ['UNIQUE', '_xlfn._xlws.'], ['SEQUENCE', '_xlfn._xlws.'], ['RANDARRAY', '_xlfn._xlws.'],
    ['TAKE', '_xlfn._xlws.'], ['DROP', '_xlfn._xlws.'], ['CHOOSECOLS', '_xlfn._xlws.'],
    ['CHOOSEROWS', '_xlfn._xlws.'], ['TOCOL', '_xlfn._xlws.'], ['TOROW', '_xlfn._xlws.'],
    ['WRAPCOLS', '_xlfn._xlws.'], ['WRAPROWS', '_xlfn._xlws.'], ['VSTACK', '_xlfn._xlws.'],
    ['HSTACK', '_xlfn._xlws.'], ['EXPAND', '_xlfn._xlws.'], ['TEXTSPLIT', '_xlfn._xlws.'],
  ]);

  toDisplay(storedFormula: string): string {
    return this.mapFunctionTokens(storedFormula, (token, fn) => {
      const storedPrefix = this.storedPrefixes.get(fn.toUpperCase());

      if (!storedPrefix) return token;
      const aliases = storedPrefix === '_xlfn._xlws.' ? [storedPrefix, '_xlfn.', '_xlws.'] : [storedPrefix];
      const matchedPrefix = aliases.find(prefix => token.toLowerCase().startsWith(prefix.toLowerCase()));

      return matchedPrefix ? token.slice(matchedPrefix.length) : token;
    });
  }

  toStored(displayFormula: string): string {
    return this.mapFunctionTokens(displayFormula, (token, fn) => {
      const storedPrefix = this.storedPrefixes.get(fn.toUpperCase());

      if (!storedPrefix || token.toLowerCase().startsWith(storedPrefix.toLowerCase())) return token;
      const name = token.replace(/^(?:_xlfn\.)?(?:_xlws\.)?/i, '');

      return `${ storedPrefix }${ name }`;
    });
  }

  private mapFunctionTokens(formula: string, replace: (token: string, name: string) => string): string {
    let result = '';
    let cursor = 0;
    let inString = false;
    let inStructuredReference = 0;

    while (cursor < formula.length) {
      const char = formula[cursor];

      if (char === '"') {
        result += char;
        if (inString && formula[cursor + 1] === '"') {
          result += '"';
          cursor += 2;
          continue;
        }
        inString = !inString;
        cursor++;
        continue;
      }
      if (!inString && char === '[') inStructuredReference++;
      if (!inString && char === ']' && inStructuredReference > 0) inStructuredReference--;
      if (inString || inStructuredReference > 0 || !/[A-Za-z_]/.test(char)) {
        result += char;
        cursor++;
        continue;
      }

      const start = cursor;

      while (cursor < formula.length && /[A-Za-z0-9_.]/.test(formula[cursor])) cursor++;
      const token = formula.slice(start, cursor);
      let lookahead = cursor;

      while (lookahead < formula.length && /\s/.test(formula[lookahead])) lookahead++;
      const functionName = token.replace(/^(?:_xlfn\.)?(?:_xlws\.)?/i, '');

      if (lookahead < formula.length && formula[lookahead] === '(') {
        result += replace(token, functionName || token);
      } else {
        result += token;
      }
    }

    return result;
  }
}
