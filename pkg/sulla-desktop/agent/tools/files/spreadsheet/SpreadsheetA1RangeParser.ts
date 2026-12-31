// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellAddress, CellRange } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

/** Parses A1 notation into the zero-based inclusive ranges used by the spreadsheet codecs. */
export class SpreadsheetA1RangeParser {
  parse(source:string):CellRange {
    const pieces = source.trim().replaceAll('$', '').split(':');
    if (pieces.length > 2 || pieces.some(piece => !piece)) throw new Error('range must be one A1 cell or an A1 range such as B2:D8');

    const start = this.parseCell(pieces[0]);
    const end = pieces.length === 2 ? this.parseCell(pieces[1]) : start;
    if (start.row > end.row || start.col > end.col) throw new Error('range start must not be below or to the right of its end');

    return { start, end };
  }

  format(range:CellRange):string {
    const start = this.formatCell(range.start);
    const end = this.formatCell(range.end);
    return start === end ? start : `${ start }:${ end }`;
  }

  cellCount(range:CellRange):number {
    return (range.end.row - range.start.row + 1) * (range.end.col - range.start.col + 1);
  }

  private parseCell(source:string):CellAddress {
    const match = /^([a-z]{1,3})([1-9][0-9]*)$/iu.exec(source.trim());
    if (!match) throw new Error(`Invalid A1 cell address: ${ source }`);

    let col = 0;
    for (const character of match[1].toUpperCase()) col = col * 26 + character.charCodeAt(0) - 64;
    const row = Number(match[2]);
    if (col < 1 || col > 16_384 || row > 1_048_576) throw new Error(`Cell address is outside the Excel grid: ${ source }`);

    return { row:row - 1, col:col - 1 };
  }

  private formatCell(address:CellAddress):string {
    let value = address.col + 1;
    let letters = '';
    while (value > 0) {
      const digit = (value - 1) % 26;
      letters = String.fromCharCode(65 + digit) + letters;
      value = Math.floor((value - 1) / 26);
    }
    return `${ letters }${ address.row + 1 }`;
  }
}
