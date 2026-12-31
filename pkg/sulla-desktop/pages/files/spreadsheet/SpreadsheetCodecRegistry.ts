// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetFileType } from '../SpreadsheetFileType';

import type { SpreadsheetCodec } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

/** Resolves a byte codec from the supported Files spreadsheet filename extension. */
export class SpreadsheetCodecRegistry {
  constructor(private readonly codecs:readonly SpreadsheetCodec[]) {}

  forFileName(fileName:string):SpreadsheetCodec {
    const format = SpreadsheetFileType.formatForPath(fileName);
    const codec = format ? this.codecs.find(candidate => candidate.formats.includes(format)) : undefined;

    if (!codec) throw new Error(`No spreadsheet codec is available for ${ fileName }.`);
    return codec;
  }

  createNewFile(fileName:string):Uint8Array {
    const format = SpreadsheetFileType.formatForPath(fileName);
    if (!format || format === 'xlsm') throw new Error(`A new spreadsheet file must use .csv or .xlsx: ${ fileName }`);

    return this.forFileName(fileName).create(format);
  }
}
