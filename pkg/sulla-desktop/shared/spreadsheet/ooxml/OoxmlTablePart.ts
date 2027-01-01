// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellAddress, CellRange } from '../SpreadsheetContracts';
import { StreamingXmlTokenizer } from './StreamingXmlTokenizer';
import { XmlTextCodec } from './XmlTextCodec';

export interface OoxmlTableDefinition {
  name:string;
  sheetId:string;
  range:CellRange;
  columnNames:readonly string[];
  headerRowCount:number;
  totalsRowCount:number;
}

/** Reads the calculation-relevant table metadata without rewriting the table part. */
export class OoxmlTablePart {
  private readonly textCodec = new XmlTextCodec();

  constructor(private readonly bytes:Uint8Array, private readonly sheetId:string) {}

  read():OoxmlTableDefinition | undefined {
    const tokenizer = new StreamingXmlTokenizer(this.textCodec.decode(this.bytes));
    let name = '';
    let range:CellRange | undefined;
    let headerRowCount = 1;
    let totalsRowCount = 0;
    let inTableColumns = false;
    const columnNames:string[] = [];
    let token;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'table' && token.attributes.ref) {
        name = token.attributes.displayName ?? token.attributes.name ?? '';
        range = this.parseRange(token.attributes.ref);
        headerRowCount = this.countAttribute(token.attributes.headerRowCount, token.attributes.headerRowShown, 1);
        totalsRowCount = this.countAttribute(token.attributes.totalsRowCount, token.attributes.totalsRowShown, 0);
      } else if (token.kind === 'start' && token.localName === 'tableColumns') {
        inTableColumns = true;
      } else if (token.kind === 'end' && token.localName === 'tableColumns') {
        inTableColumns = false;
      } else if (token.kind === 'start' && inTableColumns && token.localName === 'tableColumn') {
        columnNames.push(token.attributes.name ?? '');
      }
    }

    if (!name || !range || !columnNames.length) return undefined;
    const rowCount = range.end.row - range.start.row + 1;
    const columnCount = range.end.col - range.start.col + 1;
    if (columnNames.length !== columnCount || headerRowCount > 1 || totalsRowCount > 1 || headerRowCount + totalsRowCount > rowCount) return undefined;
    const normalizedColumns = columnNames.map(column => column.toLocaleLowerCase('en-US'));
    if (columnNames.some(column => !column.trim()) || new Set(normalizedColumns).size !== normalizedColumns.length) return undefined;

    return { name, sheetId:this.sheetId, range, columnNames, headerRowCount, totalsRowCount };
  }

  private countAttribute(countValue:string | undefined, shownValue:string | undefined, fallback:number):number {
    if (countValue !== undefined && /^\d+$/u.test(countValue)) return Number(countValue);
    if (shownValue === '0') return 0;
    if (shownValue === '1') return 1;

    return fallback;
  }

  private parseRange(source:string):CellRange | undefined {
    const cells = source.replaceAll('$', '').split(':');
    if (cells.length > 2 || cells.some(cell => !cell)) return undefined;
    const start = this.parseAddress(cells[0]);
    const end = cells.length === 2 ? this.parseAddress(cells[1]) : start;
    if (!start || !end || start.row > end.row || start.col > end.col) return undefined;

    return { start, end };
  }

  private parseAddress(source:string):CellAddress | undefined {
    const match = /^([A-Z]{1,3})([1-9]\d*)$/iu.exec(source);
    if (!match) return undefined;
    let col = 0;
    for (const letter of match[1].toUpperCase()) col = col * 26 + letter.charCodeAt(0) - 64;
    const row = Number(match[2]);
    if (col > 16_384 || row > 1_048_576) return undefined;

    return { row:row - 1, col:col - 1 };
  }
}
