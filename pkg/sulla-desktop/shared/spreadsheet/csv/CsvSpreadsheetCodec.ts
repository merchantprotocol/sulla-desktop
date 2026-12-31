// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  SpreadsheetCodec as SpreadsheetCodecContract,
  SpreadsheetFormat,
  SpreadsheetOpenResult,
} from '../SpreadsheetContracts';
import { CsvSpreadsheetDocument } from './CsvSpreadsheetDocument';

/** Byte-faithful CSV codec. A new CSV is an empty UTF-8 file with no BOM. */
export class CsvSpreadsheetCodec implements SpreadsheetCodecContract {
  readonly formats: readonly SpreadsheetFormat[] = Object.freeze(['csv']);

  open(bytes: Uint8Array, fileName: string): SpreadsheetOpenResult {
    try {
      return { ok: true, document: new CsvSpreadsheetDocument(bytes, fileName) };
    } catch (error) {
      return {
        ok: false,
        refusal: {
          reason: 'corrupt',
          message: error instanceof Error ? error.message : 'The CSV file could not be opened safely.',
        },
      };
    }
  }

  create(format: Exclude<SpreadsheetFormat, 'xlsm'>): Uint8Array {
    if (format !== 'csv') throw new Error('The CSV codec can only create CSV files.');

    return new Uint8Array(0);
  }
}
