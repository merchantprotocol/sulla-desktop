// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  SpreadsheetBlockedEdit, SpreadsheetCodec, SpreadsheetDocument, SpreadsheetEdit,
  SpreadsheetFormat, SpreadsheetOpenRefusal, SpreadsheetOpenResult,
} from '../SpreadsheetContracts';
import { FormulaTextMapper } from './FormulaTextMapper';
import { OoxmlSpreadsheetDocument } from './OoxmlSpreadsheetDocument';
import { OoxmlWorkbookIndex } from './OoxmlWorkbookIndex';
import { OoxmlZipPackageFactory } from './OoxmlZipPackageFactory';
import { OoxmlZipCorruptError, OoxmlZipWriter } from './OoxmlZipWriter';

/** Pure TypeScript OOXML codec for .xlsx and macro-preserving .xlsm workbooks. */
export class OoxmlSpreadsheetCodec implements SpreadsheetCodec {
  readonly formats = ['xlsx', 'xlsm'] as const;

  open(bytes: Uint8Array, fileName: string): SpreadsheetOpenResult {
    const refusal = this.classifyUnsupported(bytes, fileName);

    if (refusal) return { ok: false, refusal };
    try {
      const zip = new OoxmlZipWriter(bytes);
      const index = new OoxmlWorkbookIndex(zip);
      const format: SpreadsheetFormat = fileName.toLocaleLowerCase('en-US').endsWith('.xlsm') ? 'xlsm' : 'xlsx';

      return { ok: true, document: new OoxmlSpreadsheetDocument(index, zip, bytes, format, new FormulaTextMapper()) };
    } catch (error) {
      const reason = error instanceof OoxmlZipCorruptError ? 'corrupt' : 'not-a-spreadsheet';

      return { ok: false, refusal: { reason, message: error instanceof Error ? error.message : 'Unable to read OOXML workbook' } };
    }
  }

  create(format: Exclude<SpreadsheetFormat, 'xlsm'>): Uint8Array {
    if (format !== 'xlsx') throw new Error('OOXML codec only creates Excel workbooks');
    const parts = new Map<string, Uint8Array>([
      ['[Content_Types].xml', this.utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>')],
      ['_rels/.rels', this.utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')],
      ['xl/workbook.xml', this.utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>')],
      ['xl/_rels/workbook.xml.rels', this.utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')],
      ['xl/worksheets/sheet1.xml', this.utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData></sheetData></worksheet>')],
      ['xl/styles.xml', this.utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="0"/><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>')],
    ]);

    return new OoxmlZipPackageFactory().create(parts);
  }

  reopen(newBytes: Uint8Array, edits: readonly SpreadsheetEdit[]): { document: SpreadsheetDocument; blocked: SpreadsheetBlockedEdit[] } {
    const name = this.containsBytes(newBytes, this.utf8('xl/vbaProject.bin')) ? 'reopened.xlsm' : 'reopened.xlsx';
    const opened = this.open(newBytes, name);

    if (!opened.ok) throw new Error(`Cannot rebase edits onto the newer workbook: ${ opened.refusal.reason } ${ opened.refusal.message }`);
    const blocked: SpreadsheetBlockedEdit[] = [];

    for (const edit of edits) blocked.push(...opened.document.apply([edit]));

    return { document: opened.document, blocked };
  }

  private classifyUnsupported(bytes: Uint8Array, fileName: string): SpreadsheetOpenRefusal | null {
    const lowerName = fileName.toLocaleLowerCase('en-US');

    if (bytes.length >= 8 && this.startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
      if (this.containsUtf16Ascii(bytes, 'EncryptionInfo')) return { reason: 'password-protected', message: 'Password-protected Excel workbooks cannot be opened yet' };

      return { reason: 'legacy-xls', message: 'Old .xls format isn\'t supported. Save it as .xlsx in Excel or Numbers, then open that copy.' };
    }
    if (lowerName.endsWith('.xls')) return { reason: 'legacy-xls', message: 'Old .xls format isn\'t supported. Save it as .xlsx in Excel or Numbers, then open that copy.' };
    if (!lowerName.endsWith('.xlsx') && !lowerName.endsWith('.xlsm')) return { reason: 'not-a-spreadsheet', message: 'This file is not an .xlsx or .xlsm workbook' };
    if (!bytes.length) return { reason: 'not-a-spreadsheet', message: 'The file is empty and is not an OOXML workbook' };

    return null;
  }

  private utf8(text: string): Uint8Array {
    return new TextEncoder().encode(text);
  }

  private startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
    return prefix.every((value, index) => bytes[index] === value);
  }

  private containsUtf16Ascii(bytes: Uint8Array, text: string): boolean {
    const pattern = new Uint8Array(text.length * 2);

    for (let index = 0; index < text.length; index++) pattern[index * 2] = text.charCodeAt(index);
    for (let offset = 0; offset + pattern.length <= bytes.length; offset++) {
      if (pattern.every((value, index) => bytes[offset + index] === value)) return true;
    }

    return false;
  }

  private containsBytes(bytes: Uint8Array, pattern: Uint8Array): boolean {
    for (let offset = 0; offset + pattern.length <= bytes.length; offset++) {
      if (pattern.every((value, index) => bytes[offset + index] === value)) return true;
    }

    return false;
  }
}
