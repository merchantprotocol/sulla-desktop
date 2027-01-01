// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesHttpError } from '@pkg/agent/files/containerClient';
import { SpreadsheetCodecRegistry } from '@pkg/pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { SpreadsheetA1RangeParser } from './SpreadsheetA1RangeParser';
import { UniverSpreadsheetFormulaEvaluator, type SpreadsheetFormulaEvaluation } from './UniverSpreadsheetFormulaEvaluator';
import { OoxmlSpreadsheetDocument } from '@pkg/shared/spreadsheet/ooxml/OoxmlSpreadsheetDocument';

import type { SpreadsheetCell, SpreadsheetDocument, SpreadsheetEdit } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

export interface SpreadsheetFilesPort {
  agentFilesJson<T = any>(path:string, input:unknown, init?:RequestInit):Promise<T>;
  agentFilesRequest(path:string, input:unknown, init?:RequestInit):Promise<Response>;
}

interface SpreadsheetFileMetadata {
  collection_id?:unknown;
  collectionId?:unknown;
  current_version_id?:unknown;
  currentVersionId?:unknown;
  path?:unknown;
  name?:unknown;
  mime?:unknown;
  mimeType?:unknown;
}

interface SpreadsheetFileUploadResult {
  current_version_id?:unknown;
  currentVersionId?:unknown;
}

interface OpenedAgentSpreadsheet {
  fileId:string;
  fileName:string;
  versionId:string;
  mime:string;
  collectionId:string;
  path:string;
  document:SpreadsheetDocument;
}

export interface AgentSpreadsheetWriteResult {
  status:'saved' | 'unchanged' | 'conflict';
  file_id:string;
  file_name:string;
  base_version_id:string;
  current_version_id?:string | null;
  version_id?:string;
  sheet_id?:string;
  sheet_name?:string;
  range?:string;
  cells_written?:number;
  values?:Record<string, unknown>[][];
  code?:'VERSION_CONFLICT';
  message?:string;
}

/** Reads and edits real Files spreadsheet bytes through the same codecs and Files CAS upload as the grid. */
export class SpreadsheetAgentService {
  private readonly maxAgentRangeCells = 10_000;

  constructor(
    private readonly files:SpreadsheetFilesPort,
    private readonly codecs:SpreadsheetCodecRegistry,
    private readonly ranges:SpreadsheetA1RangeParser,
    private readonly formulaEvaluator:UniverSpreadsheetFormulaEvaluator,
  ) {}

  async listSheets(fileId:string, input:unknown):Promise<Record<string, unknown>> {
    const workbook = await this.openCurrent(fileId, input);
    return {
      file_id:workbook.fileId,
      file_name:workbook.fileName,
      base_version_id:workbook.versionId,
      format:workbook.document.format,
      sheets:workbook.document.sheets,
    };
  }

  async readRange(fileId:string, input:unknown, sheetSelector:string | undefined, rangeSource:string):Promise<Record<string, unknown>> {
    const workbook = await this.openCurrent(fileId, input);
    const range = this.ranges.parse(rangeSource);
    this.requireReasonableRange(range);
    const sheet = this.resolveSheet(workbook.document, sheetSelector);
    const values = (await this.readRangeCells(workbook.document, sheet.id, range)).map(row => row.map(cell => this.readCell(cell)));

    return {
      file_id:workbook.fileId,
      file_name:workbook.fileName,
      base_version_id:workbook.versionId,
      format:workbook.document.format,
      sheet:{ id:sheet.id, name:sheet.name },
      range:this.ranges.format(range),
      values,
    };
  }

  async writeRange(
    fileId:string,
    input:unknown,
    baseVersionId:string,
    sheetSelector:string | undefined,
    rangeSource:string,
    values:unknown,
  ):Promise<AgentSpreadsheetWriteResult> {
    const metadata = await this.metadata(fileId, input);
    const fileName = this.fileName(metadata, fileId);
    const currentVersion = this.versionId(metadata);
    if (currentVersion !== baseVersionId) return this.conflict(fileId, fileName, baseVersionId, currentVersion);

    const workbook = await this.open(fileId, input, metadata, baseVersionId);
    const range = this.ranges.parse(rangeSource);
    this.requireReasonableRange(range);
    const sheet = this.resolveSheet(workbook.document, sheetSelector);
    const rows = this.cellInputs(values);
    const expectedRows = range.end.row - range.start.row + 1;
    const expectedColumns = range.end.col - range.start.col + 1;
    if (rows.length !== expectedRows || rows.some(row => row.length !== expectedColumns)) {
      throw new Error(`values must be exactly ${ expectedRows } rows by ${ expectedColumns } columns for ${ this.ranges.format(range) }`);
    }

    const edits:SpreadsheetEdit[] = [];
    for (let row = 0; row < rows.length; row++) {
      for (let col = 0; col < rows[row].length; col++) {
        edits.push({
          op:'set-cell',
          sheetId:sheet.id,
          address:{ row:range.start.row + row, col:range.start.col + col },
          input:rows[row][col],
        });
      }
    }

    const blocked = workbook.document.apply(edits);
    if (blocked.length) throw new Error(`Spreadsheet codec refused the range: ${ blocked.map(issue => issue.reason).join('; ') }`);
    if (workbook.document.format !== 'csv' && workbook.document.editCount > 0) {
      await this.recalculate(workbook.document);
      workbook.document.requireFullCalculationOnLoad?.();
    }
    const saved = workbook.document.save();
    if (!saved.ok) throw new Error(`Spreadsheet codec refused the range: ${ saved.blocked.map(issue => issue.reason).join('; ') }`);
    if (saved.unchanged) {
      return {
        status:'unchanged', file_id:fileId, file_name:fileName, base_version_id:baseVersionId,
        version_id:baseVersionId, sheet_id:sheet.id, sheet_name:sheet.name,
        range:this.ranges.format(range), cells_written:0, values:this.rangeValues(workbook.document, sheet.id, range),
      };
    }

    try {
      const versionId = await this.upload(workbook, input, saved.bytes, baseVersionId);
      return {
        status:'saved', file_id:fileId, file_name:fileName, base_version_id:baseVersionId,
        version_id:versionId, sheet_id:sheet.id, sheet_name:sheet.name,
        range:this.ranges.format(range), cells_written:edits.length, values:this.rangeValues(workbook.document, sheet.id, range),
      };
    } catch (error) {
      if (!(error instanceof FilesHttpError) || error.status !== 409) throw error;
      return this.conflict(fileId, fileName, baseVersionId, error.currentVersionId ?? null, error.message);
    }
  }

  async createSpreadsheet(
    collectionId:string,
    parentPath:string,
    fileName:string,
    format:'xlsx' | 'csv',
    sheetNames:unknown,
    initialRows:unknown,
    input:unknown,
  ):Promise<Record<string, unknown>> {
    const finalName = this.creationFileName(fileName, format);
    const path = this.creationPath(parentPath, finalName);
    if (format === 'csv' && sheetNames !== undefined) throw new Error('sheet_names only applies to .xlsx files.');
    const bytes = this.codecs.createNewFile(finalName);
    const opened = this.codecs.forFileName(finalName).open(bytes, finalName);
    if (!opened.ok) throw new Error(`Cannot create ${ finalName }: ${ opened.refusal.message }`);
    const document = opened.document;

    if (format === 'xlsx') this.applySheetNames(document, sheetNames);
    this.applyInitialRows(document, initialRows);
    if (format === 'xlsx' && document.editCount > 0) {
      await this.recalculate(document);
      document.requireFullCalculationOnLoad?.();
    }
    const saved = document.save();
    if (!saved.ok) throw new Error(`Spreadsheet codec refused to create ${ finalName }: ${ saved.blocked.map(issue => issue.reason).join('; ') }`);

    const query = new URLSearchParams({ collectionId, path, createOnly:'true', message:'Created spreadsheet with agent tool' });
    let response:Response;
    try {
      response = await this.files.agentFilesRequest(`/v1/files/upload?${ query }`, input, {
        method:'PUT',
        headers:{
          'content-type':format === 'csv' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'x-sulla-expected-bytes':String(saved.bytes.byteLength),
        },
        body:Buffer.from(saved.bytes),
      });
    } catch (error) {
      if (error instanceof FilesHttpError && error.status === 409) throw new Error(`A Files item already exists at ${ path }; choose a different spreadsheet name.`, { cause:error });
      throw error;
    }
    if (!response.ok) {
      if (response.status === 409) throw new Error(`A Files item already exists at ${ path }; choose a different spreadsheet name.`);
      throw new Error(`Files could not create ${ finalName } (${ response.status }).`);
    }
    const uploaded = await response.json() as Record<string, unknown>;
    const fileId = uploaded.id ?? uploaded.file_id ?? uploaded.fileId;
    const versionId = uploaded.current_version_id ?? uploaded.currentVersionId ?? uploaded.versionId;
    if (typeof fileId !== 'string' || !fileId || typeof versionId !== 'string' || !versionId) {
      throw new Error('Files did not return the new spreadsheet id and version. Check Files before retrying.');
    }

    return {
      file_id:fileId,
      file_name:finalName,
      path,
      version_id:versionId,
      sheets:document.sheets,
      ...(format === 'csv' ? { formula_behavior:'CSV stores leading = values as literal text; it has no formula cache and does not calculate them.' } : {}),
    };
  }

  private async openCurrent(fileId:string, input:unknown):Promise<OpenedAgentSpreadsheet> {
    const metadata = await this.metadata(fileId, input);
    return this.open(fileId, input, metadata, this.versionId(metadata));
  }

  private async open(fileId:string, input:unknown, metadata:SpreadsheetFileMetadata, versionId:string):Promise<OpenedAgentSpreadsheet> {
    const path = this.filePath(metadata, fileId);
    const fileName = this.fileName(metadata, fileId);
    const collectionId = this.collectionId(metadata);
    const mime = this.mime(metadata, fileName);
    const response = await this.files.agentFilesRequest(
      `/v1/files/${ encodeURIComponent(fileId) }/download?versionId=${ encodeURIComponent(versionId) }`,
      input,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const codec = this.codecs.forFileName(fileName);
    const opened = codec.open(bytes, fileName);
    if (!opened.ok) throw new Error(`Cannot open ${ fileName }: ${ opened.refusal.message }`);

    return { fileId, fileName, versionId, mime, collectionId, path, document:opened.document };
  }

  private async metadata(fileId:string, input:unknown):Promise<SpreadsheetFileMetadata> {
    return this.files.agentFilesJson<SpreadsheetFileMetadata>(`/v1/files/${ encodeURIComponent(fileId) }`, input);
  }

  private async upload(workbook:OpenedAgentSpreadsheet, input:unknown, bytes:Uint8Array, baseVersionId:string):Promise<string> {
    const query = new URLSearchParams({
      collectionId:workbook.collectionId,
      path:workbook.path,
      baseVersionId,
      message:'Agent edited spreadsheet range',
    });
    const response = await this.files.agentFilesRequest(`/v1/files/upload?${ query }`, input, {
      method:'PUT',
      headers:{
        'content-type':workbook.mime,
        'x-sulla-expected-bytes':String(bytes.byteLength),
      },
      body:Buffer.from(bytes),
    });
    const result = await response.json() as SpreadsheetFileUploadResult;
    const versionId = result.current_version_id ?? result.currentVersionId;
    if (typeof versionId !== 'string' || !versionId) throw new Error('Files did not return the saved spreadsheet version.');
    return versionId;
  }

  private resolveSheet(document:SpreadsheetDocument, selector?:string):SpreadsheetDocument['sheets'][number] {
    const sheets = document.sheets;
    if (!sheets.length) throw new Error('This spreadsheet has no readable sheets.');
    if (!selector?.trim()) return sheets[0];
    const requested = selector.trim();
    const sheet = sheets.find(candidate => candidate.id === requested) ??
      sheets.find(candidate => candidate.name.toLocaleLowerCase('en-US') === requested.toLocaleLowerCase('en-US'));
    if (!sheet) throw new Error(`No spreadsheet sheet matches "${ requested }".`);
    return sheet;
  }

  private readCell(cell:SpreadsheetCell):Record<string, unknown> {
    return {
      value:cell.value,
      ...(typeof cell.formula === 'string' ? { formula:`=${ cell.formula }` } : {}),
      ...(cell.unevaluated ? { unevaluated:true } : {}),
    };
  }

  private async readRangeCells(
    document:SpreadsheetDocument,
    sheetId:string,
    range:ReturnType<SpreadsheetA1RangeParser['parse']>,
  ):Promise<SpreadsheetCell[][]> {
    const cells = document.readRange(sheetId, range);
    const cellsNeedingCalculation = cells.some(row => row.some(cell => cell.formula !== undefined && cell.unevaluated));

    if (!cellsNeedingCalculation || document.format === 'csv') return cells;
    let results:SpreadsheetFormulaEvaluation[] = [];

    try {
      results = await this.formulaEvaluator.evaluate(document);
    } catch {
      // A missing/failed calculation must never make a stale cached value look current.
    }
    const byIdentity = new Map<string, SpreadsheetFormulaEvaluation>(results.map(result => [
      this.formulaCellIdentity(result.sheetId, result.address), result,
    ] as const));

    return cells.map((row, rowOffset) => row.map((cell, colOffset) => {
      if (cell.formula === undefined || !cell.unevaluated) return cell;
      const result = byIdentity.get(this.formulaCellIdentity(sheetId, {
        row:range.start.row + rowOffset,
        col:range.start.col + colOffset,
      }));
      const value = result?.value ?? { kind:'empty' } as const;

      return {
        ...cell,
        value,
        ...(!result || result.unevaluated ? { unevaluated:true } : { unevaluated:undefined }),
      };
    }));
  }

  private rangeValues(document:SpreadsheetDocument, sheetId:string, range:ReturnType<SpreadsheetA1RangeParser['parse']>):Record<string, unknown>[][] {
    return document.readRange(sheetId, range).map(row => row.map(cell => this.readCell(cell)));
  }

  private cellInputs(values:unknown):string[][] {
    if (!Array.isArray(values) || !values.length || values.some(row => !Array.isArray(row) || row.length === 0)) {
      throw new Error('values must be a non-empty two-dimensional array.');
    }
    return values.map((row:unknown[]) => row.map(value => {
      if (value === null) return '';
      if (typeof value === 'string') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
      throw new Error('Spreadsheet values must be strings, finite numbers, or null; use a leading = for a formula.');
    }));
  }

  private requireReasonableRange(range:ReturnType<SpreadsheetA1RangeParser['parse']>):void {
    if (this.ranges.cellCount(range) > this.maxAgentRangeCells) {
      throw new Error(`Spreadsheet agent ranges are limited to ${ this.maxAgentRangeCells } cells per call.`);
    }
  }

  private conflict(fileId:string, fileName:string, baseVersionId:string, currentVersionId:string | null, message?:string):AgentSpreadsheetWriteResult {
    return {
      status:'conflict', code:'VERSION_CONFLICT', file_id:fileId, file_name:fileName,
      base_version_id:baseVersionId, current_version_id:currentVersionId,
      message:message ?? 'The spreadsheet changed after the supplied base_version_id. No cells were written.',
    };
  }

  private async recalculate(document:SpreadsheetDocument):Promise<void> {
    let results:SpreadsheetFormulaEvaluation[];

    try {
      results = await this.formulaEvaluator.evaluate(document);
    } catch {
      results = this.formulaCells(document).map((item):SpreadsheetFormulaEvaluation => ({
        ...item,
        value:{ kind:'empty' },
        unevaluated:true,
      }));
    }

    const downstreamFormulaCells = document instanceof OoxmlSpreadsheetDocument
      ? document.downstreamFormulaCells(document.edits)
      : undefined;
    const readOnlySheets = new Set(document.sheets.filter(sheet => sheet.readOnly).map(sheet => sheet.id));
    const resultEdits = results
      .filter(result => !readOnlySheets.has(result.sheetId)
        && (!downstreamFormulaCells || downstreamFormulaCells.has(this.formulaCellIdentity(result.sheetId, result.address))))
      .map((result):SpreadsheetEdit => ({
        op:'set-cell-result',
        sheetId:result.sheetId,
        address:result.address,
        value:result.value,
        ...(result.unevaluated ? { unevaluated:true } : {}),
      }));

    if (!resultEdits.length) return;
    const blocked = document instanceof OoxmlSpreadsheetDocument
      ? document.apply(resultEdits, downstreamFormulaCells)
      : document.apply(resultEdits);

    if (blocked.length && blocked.some(issue => issue.reason !== 'Formula result is not downstream of an edit in this session'
      && !issue.reason.includes('sheet is read-only'))) {
      throw new Error(`Spreadsheet formula result could not be saved: ${ blocked.map(issue => issue.reason).join('; ') }`);
    }
  }

  private formulaCellIdentity(sheetId:string, address:{ row:number; col:number }):string {
    return `${ sheetId }:${ address.row }:${ address.col }`;
  }

  private formulaCells(document:SpreadsheetDocument):Array<Pick<SpreadsheetFormulaEvaluation, 'sheetId' | 'address'>> {
    const formulas:Array<Pick<SpreadsheetFormulaEvaluation, 'sheetId' | 'address'>> = [];

    for (const sheet of document.sheets) {
      if (!sheet.rowCount || !sheet.colCount) continue;
      const chunkRows = Math.max(1, Math.floor(250_000 / sheet.colCount));

      for (let startRow = 0; startRow < sheet.rowCount; startRow += chunkRows) {
        const endRow = Math.min(sheet.rowCount - 1, startRow + chunkRows - 1);
        const rows = document.readRange(sheet.id, {
          start:{ row:startRow, col:0 },
          end:{ row:endRow, col:sheet.colCount - 1 },
        });

        for (let row = 0; row < rows.length; row++) for (let col = 0; col < (rows[row]?.length ?? 0); col++) {
          const cell = rows[row][col];
          if ((cell.formula !== undefined || cell.formulaSharedIndex !== undefined) && cell.formulaRepresentation === undefined) {
            formulas.push({ sheetId:sheet.id, address:{ row:startRow + row, col } });
          }
        }
      }
    }

    return formulas;
  }

  private applySheetNames(document:SpreadsheetDocument, rawNames:unknown):void {
    const names = rawNames === undefined ? ['Sheet1'] : this.sheetNameInputs(rawNames);
    if (!names.length) throw new Error('sheet_names must contain at least one worksheet name.');
    const first = document.sheets[0];
    const edits:SpreadsheetEdit[] = [];

    if (first && names[0] !== first.name) edits.push({ op:'rename-sheet', sheetId:first.id, name:names[0] });
    for (let index = 1; index < names.length; index++) edits.push({ op:'add-sheet', name:names[index], index });
    if (edits.length) {
      const blocked = document.apply(edits);
      if (blocked.length) throw new Error(`Spreadsheet codec refused sheet names: ${ blocked.map(issue => issue.reason).join('; ') }`);
    }
  }

  private applyInitialRows(document:SpreadsheetDocument, rawRows:unknown):void {
    if (rawRows === undefined) return;
    if (!Array.isArray(rawRows) || rawRows.some(row => !Array.isArray(row))) throw new Error('initial_rows must be a two-dimensional array.');
    const sheet = document.sheets[0];
    if (!sheet) throw new Error('The new spreadsheet has no first sheet.');
    const edits:SpreadsheetEdit[] = [];

    for (let row = 0; row < rawRows.length; row++) {
      const values = rawRows[row] as unknown[];
      for (let col = 0; col < values.length; col++) {
        const value = values[col];
        if (value !== null && typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) {
          throw new Error('initial_rows cells must be strings, finite numbers, or null.');
        }
        edits.push({ op:'set-cell', sheetId:sheet.id, address:{ row, col }, input:value === null ? '' : String(value) });
      }
    }
    if (edits.length) {
      const blocked = document.apply(edits);
      if (blocked.length) throw new Error(`Spreadsheet codec refused initial rows: ${ blocked.map(issue => issue.reason).join('; ') }`);
    }
  }

  private sheetNameInputs(value:unknown):string[] {
    if (!Array.isArray(value) || value.some(name => typeof name !== 'string')) throw new Error('sheet_names must be an array of worksheet names.');
    return (value as string[]).map(name => name.trim());
  }

  private creationFileName(value:string, format:'xlsx' | 'csv'):string {
    const fileName = value.trim();
    if (!fileName || /[\\/\u0000-\u001f\u007f]/u.test(fileName) || fileName === '.' || fileName === '..') {
      throw new Error('file_name must be a name without a path.');
    }
    const suffix = /\.(xlsx|csv)$/iu.exec(fileName)?.[1]?.toLocaleLowerCase('en-US');
    if (suffix && suffix !== format) throw new Error(`file_name uses .${ suffix }, but format is ${ format }.`);
    if (suffix) return fileName;
    if (/\.[^.]+$/u.test(fileName)) throw new Error('file_name must use .xlsx or .csv, or omit the extension and supply format.');
    return `${ fileName }.${ format }`;
  }

  private creationPath(parentPath:string, fileName:string):string {
    const normalized = parentPath.trim().replaceAll('\\', '/').replace(/^\/mnt\/sulla-files\/?/u, '').replace(/^\/+|\/+$/gu, '');
    const parts = normalized ? normalized.split('/') : [];
    if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('parent_path must stay inside Sulla Files.');
    return [...parts, fileName].join('/');
  }

  private versionId(metadata:SpreadsheetFileMetadata):string {
    const version = metadata.current_version_id ?? metadata.currentVersionId;
    if (typeof version !== 'string' || !version) {
      throw new Error('This spreadsheet has no current Files version to read.');
    }
    return version;
  }

  private collectionId(metadata:SpreadsheetFileMetadata):string {
    const value = metadata.collection_id ?? metadata.collectionId;
    if (typeof value !== 'string' || !value) throw new Error('Files did not return the spreadsheet collection id.');
    return value;
  }

  private filePath(metadata:SpreadsheetFileMetadata, fileId:string):string {
    if (typeof metadata.path !== 'string' || !metadata.path) throw new Error(`Files did not return a path for spreadsheet ${ fileId }.`);
    return metadata.path;
  }

  private fileName(metadata:SpreadsheetFileMetadata, fileId:string):string {
    const source = typeof metadata.path === 'string' ? metadata.path : typeof metadata.name === 'string' ? metadata.name : '';
    const fileName = source.split('/').at(-1) ?? '';
    if (!fileName || !/\.(?:csv|xlsx|xlsm)$/iu.test(fileName)) {
      throw new Error(this.unsupportedReason(fileName));
    }
    return fileName;
  }

  private unsupportedReason(fileName:string):string {
    const label = fileName ? `"${ fileName }"` : 'This file';
    if (/\.xls$/iu.test(fileName)) {
      return `${ label } can't be opened: old .xls format isn't supported. Save it as .xlsx in Excel or Numbers, then try again.`;
    }
    return `${ label } isn't a spreadsheet Sulla can open. Use a .xlsx, .xlsm or .csv file.`;
  }

  private mime(metadata:SpreadsheetFileMetadata, fileName:string):string {
    const supplied = metadata.mime ?? metadata.mimeType;
    if (typeof supplied === 'string' && supplied.trim() && supplied.trim() !== 'application/octet-stream') return supplied.trim();
    const lowerName = fileName.toLocaleLowerCase('en-US');
    if (lowerName.endsWith('.csv')) return 'text/csv';
    if (lowerName.endsWith('.xlsm')) return 'application/vnd.ms-excel.sheet.macroEnabled.12';
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
}
