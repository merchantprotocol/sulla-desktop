// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDatabaseFilesWorker } from './SheetDatabaseFilesWorker';
import { SheetDatabasePageHtmlGenerator } from './SheetDatabasePageHtmlGenerator';

import type { SheetDbColumn, SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { ToolResponse } from '../../../base';

export class FilesSheetDbCreatePageWorker extends SheetDatabaseFilesWorker {
  protected async _validatedCall(input:Record<string, unknown>):Promise<ToolResponse> {
    const fileId = await this.fileId(input);
    const sheetId = this.sheetId(input);
    const service = this.spreadsheetService();
    const description = await service.describeDatabase(fileId, input);
    const tables = description.tables as Array<{ sheetId:string; sheet_name?:string | null; columns:SheetDbColumn[] }> | undefined;
    const table = tables?.find(candidate => candidate.sheetId === sheetId);
    if (!table) throw new Error('sheet_id must identify an existing typed database table.');
    const columnIds = this.stringArray(input.columns, 'columns');
    if (!columnIds.length) throw new Error('columns must include at least one column granted to the page.');
    const columns = columnIds.map(id => {
      const column = table.columns.find(candidate => candidate.id === id);
      if (!column) throw new Error('Page column ' + id + ' is not part of sheet ' + sheetId + '.');
      return column;
    });
    const kind = input.kind as 'list' | 'form';
    const sheetName = table.sheet_name || sheetId;
    const html = new SheetDatabasePageHtmlGenerator().generate({
      title:typeof input.title === 'string' ? input.title : sheetName,
      sheetId,
      sheetName,
      kind,
      columns,
    });
    const pagePath = typeof input.page_path === 'string' ? input.page_path : '';
    const grantOperation:Extract<SheetDbOperation, { op:'save-page-grant' }> = {
      op:'save-page-grant',
      grant:{
        id:this.pageGrantId(),
        pageFileId:'',
        pagePath,
        sheetId,
        access:input.access as 'read' | 'read-add' | 'read-write',
        columnIds,
        ...(input.filters !== undefined ? { filters:this.filters(input.filters) } : {}),
      },
    };
    const result = await service.createDatabasePage(
      fileId,
      input,
      this.baseVersionId(input),
      pagePath,
      html,
      grantOperation,
      this.actor(),
      typeof input.expected_page_version_id === 'string' ? input.expected_page_version_id : undefined,
    );
    return this.mutationResponse(result);
  }
}
