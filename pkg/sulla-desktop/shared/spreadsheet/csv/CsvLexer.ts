// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CsvTextEncoding } from './CsvEncoding';

export type CsvDelimiter = ',' | ';' | '\t' | '|';
export type CsvLineTerminator = '\r\n' | '\n' | '\r' | '';

export interface CsvRowSpan {
  readonly start: number;
  readonly end: number;
  readonly terminatorStart: number;
  readonly terminatorLength: number;
  readonly fieldCount: number;
}

export interface CsvFieldToken {
  readonly start: number;
  readonly end: number;
  readonly quoted: boolean;
  readonly contentStart: number;
  readonly contentEnd: number;
  readonly suffixStart: number;
}

export interface CsvLexedRows {
  readonly rows: readonly CsvRowSpan[];
  readonly maxFieldCount: number;
  readonly dominantTerminator: CsvLineTerminator;
  readonly trailingNewline: boolean;
}

interface CsvDelimiterSample {
  readonly modeFieldCount: number;
  readonly modeCount: number;
  readonly recordCount: number;
}

/** Byte-oriented CSV scanner. It stores only row spans until a caller asks for a row's fields. */
export class CsvLexer {
  private readonly delimiterCandidates: readonly CsvDelimiter[] = [',', ';', '\t', '|'];

  constructor(private readonly bytes: Uint8Array, private readonly encoding: CsvTextEncoding) {}

  detectDelimiter(): CsvDelimiter {
    let bestDelimiter: CsvDelimiter = ',';
    let best: CsvDelimiterSample = { modeFieldCount: 1, modeCount: 0, recordCount: 0 };

    for (const delimiter of this.delimiterCandidates) {
      const sample = this.sampleDelimiter(delimiter);

      if (sample.modeFieldCount <= 1) continue;

      const coverage = sample.modeCount / sample.recordCount;
      const bestCoverage = best.modeCount / (best.recordCount || 1);

      if (coverage > bestCoverage
        || (coverage === bestCoverage && sample.modeCount > best.modeCount)
        || (coverage === bestCoverage && sample.modeCount === best.modeCount && sample.modeFieldCount > best.modeFieldCount)) {
        bestDelimiter = delimiter;
        best = sample;
      }
    }

    return bestDelimiter;
  }

  scanRows(delimiter: CsvDelimiter): CsvLexedRows {
    const rows: CsvRowSpan[] = [];
    const counts = new Map<CsvLineTerminator, number>();
    const bodyStart = this.encoding.bodyStart;
    const length = this.bytes.length;

    if (bodyStart >= length) {
      return { rows, maxFieldCount: 0, dominantTerminator: '', trailingNewline: false };
    }

    let rowStart = bodyStart;
    let fieldStart = bodyStart;
    let fieldCount = 1;
    let maxFieldCount = 1;
    let quoted = false;
    let offset = bodyStart;
    let firstTerminator: CsvLineTerminator = '';

    while (offset < length) {
      const code = this.encoding.codeAt(this.bytes, offset);

      if (quoted) {
        if (code === 0x22) {
          const next = offset + this.encoding.codeUnitWidth;

          if (next < length && this.encoding.codeAt(this.bytes, next) === 0x22) {
            offset += this.encoding.codeUnitWidth * 2;
            continue;
          }
          quoted = false;
        }
        offset += this.encoding.codeUnitWidth;
        continue;
      }

      if (offset === fieldStart && code === 0x22) {
        quoted = true;
        offset += this.encoding.codeUnitWidth;
      } else if (code === delimiter.charCodeAt(0)) {
        fieldCount++;
        offset += this.encoding.codeUnitWidth;
        fieldStart = offset;
      } else if (code === 0x0a || code === 0x0d) {
        const terminator = this.lineTerminatorAt(offset, code, length);
        const terminatorLength = terminator.length * this.encoding.codeUnitWidth;
        const row = { start: rowStart, end: offset, terminatorStart: offset, terminatorLength, fieldCount };
        rows.push(row);
        maxFieldCount = Math.max(maxFieldCount, fieldCount);
        counts.set(terminator, (counts.get(terminator) ?? 0) + 1);
        if (!firstTerminator) firstTerminator = terminator;
        offset += terminatorLength;
        rowStart = offset;
        fieldStart = offset;
        fieldCount = 1;
      } else {
        offset += this.encoding.codeUnitWidth;
      }
    }

    if (rowStart < length) {
      rows.push({ start: rowStart, end: length, terminatorStart: length, terminatorLength: 0, fieldCount });
      maxFieldCount = Math.max(maxFieldCount, fieldCount);
    }

    let dominantTerminator = firstTerminator;
    let dominantCount = 0;

    for (const [terminator, count] of counts) {
      if (count > dominantCount) {
        dominantTerminator = terminator;
        dominantCount = count;
      }
    }

    const trailingNewline = rows.length > 0 && rows[rows.length - 1].terminatorLength > 0;

    return { rows, maxFieldCount, dominantTerminator, trailingNewline };
  }

  tokenize(row: CsvRowSpan, delimiter: CsvDelimiter): CsvFieldToken[] {
    const fields: CsvFieldToken[] = [];
    let fieldStart = row.start;
    let offset = row.start;
    let openingQuote = false;
    let closingQuote = -1;

    while (offset < row.end) {
      const code = this.encoding.codeAt(this.bytes, offset);

      if (openingQuote && closingQuote < 0) {
        if (code === 0x22) {
          const next = offset + this.encoding.codeUnitWidth;

          if (next < row.end && this.encoding.codeAt(this.bytes, next) === 0x22) {
            offset += this.encoding.codeUnitWidth * 2;
            continue;
          }
          closingQuote = offset;
        }
        offset += this.encoding.codeUnitWidth;
        continue;
      }

      if (offset === fieldStart && code === 0x22) {
        openingQuote = true;
        offset += this.encoding.codeUnitWidth;
      } else if (code === delimiter.charCodeAt(0)) {
        fields.push(this.createToken(fieldStart, offset, openingQuote, closingQuote));
        offset += this.encoding.codeUnitWidth;
        fieldStart = offset;
        openingQuote = false;
        closingQuote = -1;
      } else {
        offset += this.encoding.codeUnitWidth;
      }
    }

    fields.push(this.createToken(fieldStart, row.end, openingQuote, closingQuote));

    return fields;
  }

  decodeToken(token: CsvFieldToken): string {
    if (!token.quoted) return this.encoding.decode(this.bytes, token.start, token.end);

    const width = this.encoding.codeUnitWidth;
    const decodedParts: string[] = [];
    let contentStart = token.contentStart;
    let offset = contentStart;
    let foundEscapedQuote = false;

    while (offset < token.contentEnd) {
      if (this.encoding.codeAt(this.bytes, offset) === 0x22) {
        const next = offset + width;

        if (next < token.contentEnd && this.encoding.codeAt(this.bytes, next) === 0x22) {
          foundEscapedQuote = true;
          if (offset > contentStart) decodedParts.push(this.encoding.decode(this.bytes, contentStart, offset));
          decodedParts.push('"');
          offset += width * 2;
          contentStart = offset;
          continue;
        }
      }
      offset += width;
    }

    if (!foundEscapedQuote) {
      decodedParts.push(this.encoding.decode(this.bytes, token.contentStart, token.contentEnd));
    } else if (contentStart < token.contentEnd) {
      decodedParts.push(this.encoding.decode(this.bytes, contentStart, token.contentEnd));
    }

    if (token.suffixStart < token.end) decodedParts.push(this.encoding.decode(this.bytes, token.suffixStart, token.end));

    return decodedParts.join('');
  }

  private sampleDelimiter(delimiter: CsvDelimiter): CsvDelimiterSample {
    const counts = new Map<number, number>();
    const bodyStart = this.encoding.bodyStart;
    const sampleEnd = Math.min(this.bytes.length, bodyStart + 65_536);
    let recordStart = bodyStart;
    let fieldStart = bodyStart;
    let fieldCount = 1;
    let quoted = false;
    let offset = bodyStart;
    let recordCount = 0;

    while (offset < sampleEnd && recordCount < 20) {
      const code = this.encoding.codeAt(this.bytes, offset);

      if (quoted) {
        if (code === 0x22) {
          const next = offset + this.encoding.codeUnitWidth;

          if (next < sampleEnd && this.encoding.codeAt(this.bytes, next) === 0x22) {
            offset += this.encoding.codeUnitWidth * 2;
            continue;
          }
          quoted = false;
        }
        offset += this.encoding.codeUnitWidth;
        continue;
      }

      if (offset === fieldStart && code === 0x22) {
        quoted = true;
        offset += this.encoding.codeUnitWidth;
      } else if (code === delimiter.charCodeAt(0)) {
        fieldCount++;
        offset += this.encoding.codeUnitWidth;
        fieldStart = offset;
      } else if (code === 0x0a || code === 0x0d) {
        if (this.recordHasContent(recordStart, offset)) {
          counts.set(fieldCount, (counts.get(fieldCount) ?? 0) + 1);
          recordCount++;
        }
        const term = this.lineTerminatorAt(offset, code, sampleEnd);
        offset += term.length * this.encoding.codeUnitWidth;
        recordStart = offset;
        fieldStart = offset;
        fieldCount = 1;
      } else {
        offset += this.encoding.codeUnitWidth;
      }
    }

    if (offset >= sampleEnd && recordStart < sampleEnd && recordCount < 20
      && this.recordHasContent(recordStart, sampleEnd)) {
      counts.set(fieldCount, (counts.get(fieldCount) ?? 0) + 1);
      recordCount++;
    }

    let modeFieldCount = 1;
    let modeCount = 0;

    for (const [count, frequency] of counts) {
      if (frequency > modeCount || (frequency === modeCount && count > modeFieldCount)) {
        modeFieldCount = count;
        modeCount = frequency;
      }
    }

    return { modeFieldCount, modeCount, recordCount };
  }

  private recordHasContent(start: number, end: number): boolean {
    for (let offset = start; offset < end; offset += this.encoding.codeUnitWidth) {
      const code = this.encoding.codeAt(this.bytes, offset);
      if (code !== 0x0a && code !== 0x0d && code !== 0x20 && code !== 0x09) return true;
    }

    return false;
  }

  private lineTerminatorAt(offset: number, code: number, end: number): CsvLineTerminator {
    const next = offset + this.encoding.codeUnitWidth;

    if (code === 0x0d && next < end && this.encoding.codeAt(this.bytes, next) === 0x0a) return '\r\n';

    return code === 0x0d ? '\r' : '\n';
  }

  private createToken(start: number, end: number, openingQuote: boolean, closingQuote: number): CsvFieldToken {
    const quoted = openingQuote && closingQuote >= 0;
    const width = this.encoding.codeUnitWidth;

    if (!quoted) return { start, end, quoted: false, contentStart: start, contentEnd: end, suffixStart: end };

    return {
      start,
      end,
      quoted,
      contentStart: start + width,
      contentEnd: closingQuote,
      suffixStart: closingQuote + width,
    };
  }
}
