// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetFilesWorker } from './SpreadsheetFilesWorker';

import type { ToolResponse } from '../../base';

interface SpreadsheetParentFolder {
  collectionId:string;
  folderPath?:string;
  kind:'folder' | 'file';
}

interface SpreadsheetCollection {
  id?:unknown;
  systemArea?:unknown;
  is_default?:unknown;
  explorer_path?:unknown;
}

/** Creates a new spreadsheet through Files' atomic create-only binary upload. */
export class FilesSpreadsheetCreateWorker extends SpreadsheetFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const parentPath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!parentPath) throw new Error('path must identify the parent Files folder.');
    const parent = await this.parentFolder(parentPath, input);
    const fileName = typeof input.file_name === 'string' ? input.file_name : '';
    const format = this.format(fileName, input.format);
    const result = await this.spreadsheetService().createSpreadsheet(
      parent.collectionId,
      parent.folderPath ?? '',
      fileName,
      format,
      input.sheet_names,
      input.initial_rows,
      input,
    );

    return this.result(result);
  }

  private async parentFolder(path:string, input:Record<string, unknown>):Promise<SpreadsheetParentFolder> {
    const root = path.replaceAll('\\', '/').replace(/\/$/u, '') === '/mnt/sulla-files';
    if (root) {
      const collections = await this.containerJson<SpreadsheetCollection[]>('/v1/collections', input);
      const home = collections.find(item => item.systemArea !== true && (item.is_default === true || item.explorer_path === ''));
      if (typeof home?.id !== 'string') throw new Error('The default Files folder is unavailable.');
      return { collectionId:home.id, folderPath:'', kind:'folder' };
    }
    const resolved = await this.resolvePath({ ...input, path }) as SpreadsheetParentFolder | undefined;
    if (!resolved || resolved.kind !== 'folder') throw new Error('path must resolve to an existing Files folder.');
    return resolved;
  }

  private format(fileName:string, supplied:unknown):'xlsx' | 'csv' {
    if (supplied !== undefined && supplied !== 'xlsx' && supplied !== 'csv') throw new Error('format must be xlsx or csv.');
    const extension = /\.(xlsx|csv)$/iu.exec(fileName.trim())?.[1]?.toLocaleLowerCase('en-US');
    const inferred = extension === 'csv' ? 'csv' : extension === 'xlsx' ? 'xlsx' : undefined;
    if (inferred && supplied && inferred !== supplied) throw new Error(`file_name uses .${ inferred }, but format is ${ supplied }.`);
    if (inferred) return inferred;
    return supplied === 'csv' ? 'csv' : 'xlsx';
  }
}
