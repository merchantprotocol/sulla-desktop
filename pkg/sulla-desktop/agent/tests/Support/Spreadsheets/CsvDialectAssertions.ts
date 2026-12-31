// SPDX-License-Identifier: GPL-2.0-or-later

export type CsvDelimiter = ',' | ';' | '\t';

export interface CsvDialect {
  encoding:        'utf-8' | 'windows-1252';
  bom:             boolean;
  eol:             'crlf' | 'lf' | 'none';
  trailingNewline: boolean;
}

export interface CsvCellRef {
  row:    number;
  column: number;
}

/**
 * Byte-level CSV checks (B2). Records are tokenised over latin1 so every byte
 * survives; delimiter, quote, CR and LF are ASCII in both supported encodings.
 */
export class CsvDialectAssertions {
  /** Raw field tokens (quotes included) per record. */
  records(data: Buffer, delimiter: CsvDelimiter): string[][] {
    const text = this.body(data).toString('latin1');
    const records: string[][] = [];
    let record: string[] = [];
    let start = 0;
    let quoted = false;

    for (let index = 0; index < text.length; index++) {
      const char = text[index];

      if (quoted) {
        if (char === '"' && text[index + 1] === '"') index++;
        else if (char === '"') quoted = false;
      } else if (char === '"' && index === start) {
        quoted = true;
      } else if (char === delimiter || char === '\n' || (char === '\r' && text[index + 1] === '\n')) {
        record.push(text.slice(start, index));
        if (char !== delimiter) {
          records.push(record);
          record = [];
          if (char === '\r') index++;
        }
        start = index + 1;
      }
    }
    if (quoted) throw new Error('CSV has an unterminated quoted field');
    if (start < text.length || record.length) records.push([...record, text.slice(start)]);

    return records;
  }

  dialect(data: Buffer): CsvDialect {
    const body = this.body(data);
    // Line endings inside quoted fields are cell content, not the file's dialect.
    const outside = body.toString('latin1').replace(/"(?:[^"]|"")*"/g, '""');
    const crlf = outside.split('\r\n').length - 1;
    const lf = outside.split('\n').length - 1 - crlf;

    if (crlf && lf) throw new Error(`CSV mixes line endings (${ crlf } CRLF, ${ lf } LF)`);

    return {
      encoding:        this.isUtf8(body) ? 'utf-8' : 'windows-1252',
      bom:             body.length !== data.length,
      eol:             crlf ? 'crlf' : lf ? 'lf' : 'none',
      trailingNewline: body.length > 0 && body[body.length - 1] === 0x0a,
    };
  }

  /** A no-edit save must not move a single byte. */
  assertByteIdentical(before: Buffer, after: Buffer): void {
    if (before.equals(after)) return;
    let at = 0;

    while (at < before.length && before[at] === after[at]) at++;
    throw new Error(`CSV differs from byte ${ at } (lengths ${ before.length } -> ${ after.length })`);
  }

  /**
   * After an edit: same BOM, encoding, line endings and final newline, and every field
   * outside `edited` keeps its exact bytes (so its delimiter and quoting too).
   * Only for edits that do not add or remove rows or columns.
   */
  assertOnlyCellsChanged(before: Buffer, after: Buffer, delimiter: CsvDelimiter, edited: CsvCellRef[]): void {
    this.assertSameDialect(before, after);
    const source = this.records(before, delimiter);
    const saved = this.records(after, delimiter);
    const problems: string[] = [];

    if (source.length !== saved.length) problems.push(`row count ${ source.length } -> ${ saved.length }`);
    source.forEach((record, row) => {
      if (saved[row] && saved[row].length !== record.length) problems.push(`row ${ row } has ${ saved[row].length } fields, had ${ record.length }`);
      record.forEach((field, column) => {
        const isEdited = edited.some(cell => cell.row === row && cell.column === column);

        if (!isEdited && saved[row]?.[column] !== field) problems.push(`untouched cell r${ row }c${ column } changed`);
      });
    });
    if (problems.length) throw new Error(`CSV round-trip broke:\n  ${ problems.slice(0, 20).join('\n  ') }`);
  }

  /** For structural edits, where cells move but the file's dialect must not. */
  assertSameDialect(before: Buffer, after: Buffer): void {
    const source = this.dialect(before);
    const saved = this.dialect(after);
    const keys: (keyof CsvDialect)[] = ['bom', 'eol', 'trailingNewline', 'encoding'];
    // A pure-ASCII result is valid in either encoding.
    const ascii = after.every(byte => byte < 0x80);
    const differences = keys
      .filter(key => source[key] !== saved[key])
      .filter(key => !(key === 'encoding' && ascii))
      // A one-line file has no line ending to preserve.
      .filter(key => !(key === 'eol' && source.eol === 'none'));

    if (differences.length) {
      throw new Error(`CSV dialect changed: ${ differences.map(key => `${ key } ${ source[key] } -> ${ saved[key] }`).join(', ') }`);
    }
  }

  private body(data: Buffer): Buffer {
    return data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? data.subarray(3) : data;
  }

  private isUtf8(data: Buffer): boolean {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(data);

      return true;
    } catch {
      return false;
    }
  }
}
