// SPDX-License-Identifier: GPL-2.0-or-later
import type {
  CellValue, SpreadsheetCell, SpreadsheetCodec, SpreadsheetDocument, SpreadsheetFormat,
} from '../../../../shared/spreadsheet/SpreadsheetContracts';

/**
 * Finds the codec in a folder of modules by the contract it implements, so the specs
 * do not depend on class or file names. An empty folder means "not built yet".
 */
export class CodecLocator {
  constructor(private readonly modules: Record<string, Record<string, unknown>>) {}

  get built(): boolean {
    return Object.keys(this.modules).length > 0;
  }

  codec(format: SpreadsheetFormat): SpreadsheetCodec {
    for (const exports of Object.values(this.modules)) {
      for (const value of Object.values(exports)) {
        const codec = this.instance(value);

        if (codec?.formats?.includes(format)) return codec;
      }
    }
    throw new Error(`No exported SpreadsheetCodec (constructible without arguments) handles ${ format }`);
  }

  open(format: SpreadsheetFormat, bytes: Uint8Array, fileName: string): SpreadsheetDocument {
    const result = this.codec(format).open(new Uint8Array(bytes), fileName);

    if (!result.ok) throw new Error(`${ fileName } was refused: ${ result.refusal.reason } ${ result.refusal.message }`);

    return result.document;
  }

  saved(document: SpreadsheetDocument): Buffer {
    const result = document.save();

    if (!result.ok) throw new Error(`Save blocked: ${ result.blocked.map(b => b.reason).join('; ') }`);

    return Buffer.from(result.bytes);
  }

  /** What a person would see in a constant cell, keeping the original spelling of numbers. */
  text(cell: SpreadsheetCell): string {
    const value: CellValue = cell.value;

    switch (value.kind) {
    case 'text': return value.text;
    case 'number': return value.raw ?? String(value.value);
    case 'date': return value.raw ?? String(value.serial);
    case 'boolean': return value.value ? 'TRUE' : 'FALSE';
    case 'error': return value.code;
    default: return '';
    }
  }

  private instance(value: unknown): SpreadsheetCodec | null {
    if (value && typeof value === 'object' && 'open' in value && 'formats' in value) return value as SpreadsheetCodec;
    if (typeof value !== 'function' || typeof value.prototype?.open !== 'function') return null;
    try {
      return new (value as new () => SpreadsheetCodec)();
    } catch {
      return null;
    }
  }
}
