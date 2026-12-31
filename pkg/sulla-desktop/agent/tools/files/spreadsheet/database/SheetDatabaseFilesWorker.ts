// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { SpreadsheetFilesWorker } from '../SpreadsheetFilesWorker';

import type { ToolResponse } from '../../../base';
import type { SheetDatabaseActor, SheetDbFilter, SheetDbOperation, SheetDbView } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { AgentSheetDatabaseMutationResult } from '../SpreadsheetAgentService';

export abstract class SheetDatabaseFilesWorker extends SpreadsheetFilesWorker {
  protected fileId(input:Record<string, unknown>):Promise<string> {
    return this.requireFileId(input);
  }

  protected baseVersionId(input:Record<string, unknown>):string {
    const versionId = typeof input.base_version_id === 'string' ? input.base_version_id.trim() : '';
    if (!versionId) throw new Error('base_version_id is required to safely change a sheet database.');
    return versionId;
  }

  protected actor():SheetDatabaseActor {
    const metadata = (this.state as any)?.metadata ?? {};
    const id = String(this.executionContext?.agent_id || metadata.agentId || metadata.wsChannel || 'agent').trim() || 'agent';
    const name = String(metadata.agentName || metadata.agent?.name || metadata.agentLabel || (id === 'agent' ? 'Sulla' : id)).trim() || 'Sulla';
    return { kind:'agent', id, name };
  }

  protected async apply(input:Record<string, unknown>, operation:SheetDbOperation):Promise<ToolResponse> {
    const fileId = await this.fileId(input);
    const result = await this.spreadsheetService().applyDatabaseOperations(
      fileId,
      input,
      this.baseVersionId(input),
      [operation],
      this.actor(),
    );
    return this.mutationResponse(result);
  }

  protected mutationResponse(result:AgentSheetDatabaseMutationResult):ToolResponse {
    return this.result(result, result.status !== 'conflict' && result.status !== 'rejected');
  }

  protected sheetId(input:Record<string, unknown>):string {
    return this.requiredString(input, 'sheet_id');
  }

  protected requiredString(input:Record<string, unknown>, key:string):string {
    const value = typeof input[key] === 'string' ? input[key].trim() : '';
    if (!value) throw new Error(key + ' is required.');
    return value;
  }

  protected filters(input:unknown):SheetDbFilter[] {
    if (input === undefined) return [];
    if (!Array.isArray(input)) throw new Error('filters must be an array.');
    return input.map((raw, index) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('filters[' + index + '] must be an object.');
      const value = raw as Record<string, unknown>;
      const columnId = typeof value.column_id === 'string' ? value.column_id.trim() : '';
      if (!columnId || typeof value.op !== 'string') throw new Error('filters[' + index + '] requires column_id and op.');
      return {
        columnId,
        op:value.op as SheetDbFilter['op'],
        ...(value.value !== undefined ? { value:value.value as SheetDbFilter['value'] } : {}),
      };
    });
  }

  protected view(input:unknown):SheetDbView {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('view must be an object.');
    const value = input as Record<string, unknown>;
    const view:SheetDbView = {
      id:this.requiredString(value, 'id'),
      name:this.requiredString(value, 'name'),
      kind:this.requiredString(value, 'kind') as SheetDbView['kind'],
      sheetId:this.requiredString(value, 'sheet_id'),
      filters:this.filters(value.filters ?? []),
    };
    if (Array.isArray(value.sort)) {
      view.sort = value.sort.map((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('view.sort[' + index + '] must be an object.');
        const sort = entry as Record<string, unknown>;
        if (typeof sort.column_id !== 'string' || !['asc', 'desc'].includes(String(sort.direction))) {
          throw new Error('view.sort[' + index + '] requires column_id and direction asc|desc.');
        }
        return { columnId:sort.column_id, direction:sort.direction as 'asc' | 'desc' };
      });
    }
    if (Array.isArray(value.hidden_column_ids)) view.hiddenColumnIds = this.stringArray(value.hidden_column_ids, 'view.hidden_column_ids');
    if (typeof value.group_by_column_id === 'string') view.groupByColumnId = value.group_by_column_id;
    if (typeof value.date_column_id === 'string') view.dateColumnId = value.date_column_id;
    if (typeof value.end_date_column_id === 'string') view.endDateColumnId = value.end_date_column_id;
    if (Array.isArray(value.form_column_ids)) view.formColumnIds = this.stringArray(value.form_column_ids, 'view.form_column_ids');
    return view;
  }

  protected stringArray(value:unknown, label:string):string[] {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error(label + ' must be an array of strings.');
    return value.map(item => (item as string).trim()).filter(Boolean);
  }

  protected pageGrantId():string {
    return randomUUID();
  }
}
