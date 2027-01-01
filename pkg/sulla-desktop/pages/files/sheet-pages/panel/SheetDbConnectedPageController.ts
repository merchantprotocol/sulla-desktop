// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { FilesDataSource, FilesItem } from '../../types';

export type SheetDbConnectedPageAccess = 'read' | 'read-add';

/** Owns discovery and validation for adding an existing Files HTML page to a sheet. */
export class SheetDbConnectedPageController {
  private candidates:FilesItem[] = [];

  constructor(private readonly files:FilesDataSource) {}

  async availablePages(database:SheetDatabase, collectionId:string):Promise<FilesItem[]> {
    this.files.selectCollection?.(collectionId);
    const items = this.files.listFolderTree
      ? await this.files.listFolderTree('')
      : (await this.files.load()).files;
    const connectedIds = new Set(database.schema().pages.map(grant => grant.pageFileId));
    this.candidates = items.filter(item => !item.deletedAt && this.isHtmlPage(item) && !connectedIds.has(item.id));
    return [...this.candidates].sort((left, right) => left.path.localeCompare(right.path));
  }

  createGrant(
    database:SheetDatabase,
    sheetId:string,
    pageFileId:string,
    access:SheetDbConnectedPageAccess,
    columnIds:readonly string[],
  ):SheetDbPageGrant {
    const page = this.candidates.find(candidate => candidate.id === pageFileId);
    if (!page) throw new Error('Choose an unconnected HTML page from this Files collection.');
    const table = database.schema().tables.find(candidate => candidate.sheetId === sheetId);
    if (!table) throw new Error('This sheet is no longer a database table.');
    const availableColumnIds = new Set(table.columns.map(column => column.id));
    const selectedColumnIds = [...new Set(columnIds)].filter(id => availableColumnIds.has(id));
    if (!selectedColumnIds.length) throw new Error('Choose at least one column this page can see.');

    return {
      id:globalThis.crypto.randomUUID(),
      pageFileId:page.id,
      pagePath:page.path,
      sheetId,
      access,
      columnIds:selectedColumnIds,
    };
  }

  private isHtmlPage(item:FilesItem):boolean {
    return /\.html?$/iu.test(item.path) || item.mime.toLowerCase().includes('text/html');
  }
}
