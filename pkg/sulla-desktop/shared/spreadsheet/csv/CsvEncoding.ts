// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type CsvEncodingName = 'utf-8' | 'windows-1252' | 'utf-16le' | 'utf-16be';

export type CsvTextEncodingResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; character: string; codePoint: number };

/** Small, explicit Windows-1252 encoder; unsupported characters are never replaced silently. */
export class Windows1252Encoder {
  private readonly specialCodePoints: readonly number[] = [
    0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
    0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
    0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
    0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
  ];

  encode(value: string): CsvTextEncodingResult {
    const output: number[] = [];

    for (const character of value) {
      const codePoint = character.codePointAt(0)!;

      if (codePoint <= 0x7f || (codePoint >= 0xa0 && codePoint <= 0xff)) {
        output.push(codePoint);
        continue;
      }

      const specialIndex = this.specialCodePoints.indexOf(codePoint);

      if (specialIndex >= 0) {
        output.push(0x80 + specialIndex);
        continue;
      }

      return { ok: false, character, codePoint };
    }

    return { ok: true, bytes: new Uint8Array(output) };
  }
}

/** Detects and preserves a CSV's byte encoding and byte-order mark. */
export class CsvTextEncoding {
  readonly name: CsvEncodingName;
  readonly byteOrderMark: Uint8Array;
  readonly bodyStart: number;
  readonly codeUnitWidth: 1 | 2;
  readonly warnings: readonly string[];
  private readonly decoder: TextDecoder;
  private readonly windows1252Encoder = new Windows1252Encoder();
  private readonly utf8Encoder = new TextEncoder();

  constructor(bytes: Uint8Array) {
    const warnings: string[] = [];
    let name: CsvEncodingName = 'utf-8';
    let bodyStart = 0;

    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      name = 'utf-8';
      bodyStart = 3;
    } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      name = 'utf-16le';
      bodyStart = 2;
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      name = 'utf-16be';
      bodyStart = 2;
    } else if (!this.isStrictUtf8(bytes)) {
      name = 'windows-1252';

      if (bytes.some(byte => byte >= 0x80 && byte <= 0x9f)) {
        warnings.push('This CSV contains bytes that are ambiguous between Latin-1 and Windows-1252; it was opened as Windows-1252.');
      }
    }

    if ((name === 'utf-16le' || name === 'utf-16be') && (bytes.length - bodyStart) % 2 !== 0) {
      throw new Error('The UTF-16 CSV ends with an incomplete code unit.');
    }

    this.name = name;
    this.bodyStart = bodyStart;
    this.codeUnitWidth = name === 'utf-16le' || name === 'utf-16be' ? 2 : 1;
    this.byteOrderMark = bytes.slice(0, bodyStart);
    this.warnings = Object.freeze(warnings);
    this.decoder = new TextDecoder(name, { ignoreBOM: true });
  }

  decode(bytes: Uint8Array, start: number, end: number): string {
    return this.decoder.decode(bytes.subarray(start, end));
  }

  encode(value: string): CsvTextEncodingResult {
    if (this.name === 'windows-1252') return this.windows1252Encoder.encode(value);
    if (this.name === 'utf-8') return { ok: true, bytes: this.utf8Encoder.encode(value) };

    const bytes = new Uint8Array(value.length * 2);
    const littleEndian = this.name === 'utf-16le';

    for (let index = 0; index < value.length; index++) {
      const codeUnit = value.charCodeAt(index);
      const offset = index * 2;
      bytes[offset + (littleEndian ? 0 : 1)] = codeUnit & 0xff;
      bytes[offset + (littleEndian ? 1 : 0)] = codeUnit >>> 8;
    }

    return { ok: true, bytes };
  }

  codeAt(bytes: Uint8Array, offset: number): number {
    if (this.codeUnitWidth === 1) return bytes[offset];

    return this.name === 'utf-16le'
      ? bytes[offset] | (bytes[offset + 1] << 8)
      : (bytes[offset] << 8) | bytes[offset + 1];
  }

  encodeAscii(value: string): Uint8Array {
    const encoded = this.encode(value);

    if (!encoded.ok) throw new Error(`ASCII text could not be encoded as ${ this.name }.`);

    return encoded.bytes;
  }

  private isStrictUtf8(bytes: Uint8Array): boolean {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);

      return true;
    } catch {
      return false;
    }
  }
}
