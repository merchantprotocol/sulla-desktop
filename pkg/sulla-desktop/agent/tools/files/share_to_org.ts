// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolResponse } from '../base';
import { NO_ORG_COLLECTION_MESSAGE } from './list_shared';
import { SpreadsheetFilesWorker } from './spreadsheet/SpreadsheetFilesWorker';
import { FilesListingPager } from '@pkg/agent/files/FilesListingPager';

import type { SheetDbActor, SheetDbPageGrant, SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SpreadsheetAgentService } from './spreadsheet/SpreadsheetAgentService';

interface ShareFileRecord { id?:string; path?:string; mime?:string; collection_id?:string; current_version_id?:string }
interface ConnectedPageCopy { sourceId:string; pageFileId:string; path:string; mime:string }
interface ConnectedPagePlan { grants:SheetDbPageGrant[]; pages:ConnectedPageCopy[] }

/** Copies a source file, optionally rebinding connected-page grants to org-copy file ids. */
export class FilesShareToOrgWorker extends SpreadsheetFilesWorker {
  name = ''; description = '';
  protected async _validatedCall(input: any): Promise<ToolResponse> {
    if (input.overwrite === true) throw new Error('overwrite is not supported; choose a new name');
    const collections = await this.containerJson<any[]>('/v1/collections', input);
    const collection = collections.find(item => item.workspaceScope === 'organization' && (
      input.collectionId ? item.id === input.collectionId : item.orgName === input.orgName && item.name === input.collectionName
    ));
    if (!collection) throw new Error(NO_ORG_COLLECTION_MESSAGE);
    const level = collection.level ?? collection.access_role;
    if (level === 'view') throw new Error(`You can view ${collection.name} but not add files to it; ask an org admin for edit`);
    if (!['edit', 'manage', 'owner', 'admin'].includes(level)) throw new Error(`You do not have edit access to ${collection.name}`);
    const source = input.source;
    const sourceIsId = typeof source === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(source);
    const resolved = input.file_id || sourceIsId ? undefined : await this.resolvePath({ path: source });
    const fileId = input.file_id ?? (sourceIsId ? source : resolved?.fileId);
    if (!fileId) throw new Error('source must resolve to a Files file or file_id');
    const detail = await this.containerJson<ShareFileRecord>(`/v1/files/${encodeURIComponent(fileId)}`, input);
    const sourcePath = String(detail.path ?? input.source ?? fileId).replaceAll('\\', '/').replace(/^\/+/, '');
    const fileName = input.name ?? sourcePath.split('/').filter(Boolean).at(-1);
    if (!fileName) throw new Error('Could not determine source file name');
    const includePages = input.include_connected_pages === true;
    if (includePages && (input.folder || input.name)) throw new Error('include_connected_pages preserves workbook and page paths; omit folder and name overrides.');
    const destinationPath = includePages ? sourcePath : [input.folder, fileName].filter(Boolean).join('/');
    const spreadsheet = includePages ? this.spreadsheetService() : undefined;
    const connected = includePages ? await this.connectedPages(fileId, detail, input, spreadsheet!) : { grants:[], pages:[] };
    const targets = [{ sourceId:fileId, path:destinationPath, mime:detail.mime ?? 'application/octet-stream' }, ...connected.pages];
    for (const target of targets) {
      if (await this.fileAtPath(collection.id, target.path, input)) throw new Error(`The organization collection already contains ${ target.path }; no files were copied.`);
    }

    const copied:Array<{ id:string; path:string; versionId?:string }> = [];
    try {
      for (const target of targets) copied.push(await this.copy(target.sourceId, target.path, target.mime, collection.id, input));
      if (includePages && spreadsheet) {
        copied[0].versionId = await this.rebindConnectedPageGrants(copied[0], connected, copied, input, spreadsheet);
      }
    }
    catch (error) {
      try { await this.rollback(copied, input); }
      catch (rollbackError) { throw new Error(`Organization copy failed, and Files could not remove every partial copy: ${ rollbackError instanceof Error ? rollbackError.message : String(rollbackError) }`); }
      throw error;
    }
    const result = {
      collectionId:collection.id,
      workbook:{ path:copied[0].path, fileId:copied[0].id, versionId:copied[0].versionId },
      connectedPages:copied.slice(1).map(page => ({ path:page.path, fileId:page.id, versionId:page.versionId })),
      workbookBytesCopiedUnchanged:!includePages,
    };
    return { successBoolean: true, responseString: JSON.stringify(result), result };
  }

  private async connectedPages(fileId:string, detail:ShareFileRecord, input:unknown, spreadsheet:SpreadsheetAgentService):Promise<ConnectedPagePlan> {
    if (!/\.(?:xlsx|xlsm)$/iu.test(String(detail.path ?? ''))) throw new Error('include_connected_pages requires an .xlsx or .xlsm workbook.');
    const description = await spreadsheet.describeDatabase(fileId, input);
    const grants = Array.isArray(description.pages) ? description.pages as SheetDbPageGrant[] : [];
    if (!grants.length) throw new Error('This workbook has no connected page grants to share.');
    const sourceCollectionId = String(detail.collection_id ?? '');
    if (!sourceCollectionId) throw new Error('Files did not return the workbook source collection.');
    const copies = new Map<string, ConnectedPageCopy>();
    for (const grant of grants) {
      const pagePath = grant.pagePath;
      const parts = String(pagePath).replaceAll('\\', '/').split('/');
      if (!grant.pageFileId?.trim() || !pagePath || pagePath.startsWith('/') || parts.some(part => !part || part === '.' || part === '..') || !/\.html?$/iu.test(pagePath)) {
        throw new Error('A connected page grant has an unsafe or unsupported Files path.');
      }
      const previous = copies.get(grant.pageFileId);
      if (previous) {
        if (previous.path !== pagePath) throw new Error('One connected page Files id is bound to multiple paths.');
        continue;
      }
      const parent = parts.slice(0, -1).join('/');
      const page = await this.fileAtPath(sourceCollectionId, pagePath, input, parent);
      if (!page?.id) throw new Error(`Connected page ${ pagePath } is missing from the workbook collection.`);
      if (page.id !== grant.pageFileId) throw new Error(`Connected page ${ pagePath } no longer matches its workbook grant.`);
      copies.set(grant.pageFileId, { sourceId:page.id, pageFileId:grant.pageFileId, path:pagePath, mime:page.mime ?? 'text/html' });
    }
    return { grants, pages:[...copies.values()] };
  }

  private async rebindConnectedPageGrants(
    workbook:{ id:string; path:string; versionId?:string },
    connected:ConnectedPagePlan,
    copied:Array<{ id:string; path:string; versionId?:string }>,
    input:unknown,
    spreadsheet:SpreadsheetAgentService,
  ):Promise<string | undefined> {
    const description = await spreadsheet.describeDatabase(workbook.id, input);
    const baseVersionId = typeof description.base_version_id === 'string' ? description.base_version_id : '';
    const copiedGrants = Array.isArray(description.pages) ? description.pages as SheetDbPageGrant[] : [];
    if (!baseVersionId || copiedGrants.length !== connected.grants.length) throw new Error('The copied workbook grants could not be read back for rebinding.');
    const pageCopies = new Map(connected.pages.map(page => [page.pageFileId, page]));
    const originalGrants = new Map(connected.grants.map(grant => [grant.id, grant]));
    const copiedPageIds = new Map<string, string>();
    connected.pages.forEach((page, index) => {
      const copy = copied[index + 1];
      if (!copy?.id) throw new Error(`Files did not return an id for the copied connected page ${ page.path }.`);
      copiedPageIds.set(page.pageFileId, copy.id);
    });
    const operations:SheetDbOperation[] = [];
    for (const grant of copiedGrants) {
      const original = originalGrants.get(grant.id);
      const page = original ? pageCopies.get(original.pageFileId) : undefined;
      const pageFileId = original ? copiedPageIds.get(original.pageFileId) : undefined;
      if (!original || !page || !pageFileId) throw new Error('The copied workbook contains a grant without a copied connected page.');
      const { publicLink:_publicLink, ...grantWithoutPublicLink } = grant;
      operations.push({ op:'delete-page-grant', grantId:grant.id });
      operations.push({ op:'save-page-grant', grant:{ ...grantWithoutPublicLink, pageFileId, pagePath:page.path } });
    }
    const result = await spreadsheet.applyDatabaseOperations(workbook.id, input, baseVersionId, operations, this.actor());
    if (result.status !== 'saved' && result.status !== 'unchanged') throw new Error(result.message ?? 'The copied workbook could not bind its connected pages.');
    return result.version_id ?? result.current_version_id ?? workbook.versionId;
  }

  private actor():SheetDbActor {
    const metadata = (this.state as any)?.metadata ?? {};
    const id = String(this.executionContext?.agent_id || metadata.agentId || metadata.wsChannel || 'agent').trim() || 'agent';
    const name = String(metadata.agentName || metadata.agent?.name || metadata.agentLabel || (id === 'agent' ? 'Sulla' : id)).trim() || 'Sulla';
    return { kind:'agent', id, name };
  }

  private async fileAtPath(collectionId:string, path:string, input:unknown, parentPath = this.parent(path)):Promise<ShareFileRecord | undefined> {
    for await (const page of FilesListingPager.pages<ShareFileRecord>(url => this.containerRequest(url, input), '/v1/files', { collectionId, path:parentPath, children:'true', trash:'false' })) {
      const match = page.find(file => file.path === path);
      if (match) return match;
    }
    return undefined;
  }

  private parent(path:string):string {
    return path.split('/').slice(0, -1).join('/');
  }

  private async copy(sourceId:string, path:string, mime:string, collectionId:string, input:unknown):Promise<{ id:string; path:string; versionId?:string }> {
    const response = await this.containerRequest(`/v1/files/${encodeURIComponent(sourceId)}/download`, input);
    if (!response.ok) throw new Error(`Unable to read source file (${response.status})`);
    const content = await response.arrayBuffer();
    const upload = await this.containerRequest(`/v1/files/import?collectionId=${encodeURIComponent(collectionId)}&path=${encodeURIComponent(path)}`, input, {
      method:'PUT',
      headers:{ 'content-type':mime, 'x-sulla-expected-bytes':String(content.byteLength) },
      body:content,
    });
    if (!upload.ok) throw new Error(`Unable to copy ${ path } into the organization collection (${upload.status})`);
    const result = await upload.json() as ShareFileRecord;
    if (!result.id) throw new Error(`Files did not return an id for ${ path }.`);
    return { id:result.id, path:String(result.path ?? path), versionId:result.current_version_id };
  }

  private async rollback(copied:Array<{ id:string }>, input:unknown):Promise<void> {
    for (const file of copied.reverse()) {
      const response = await this.containerRequest(`/v1/files/${encodeURIComponent(file.id)}`, input, { method:'DELETE' });
      if (!response.ok && response.status !== 404) throw new Error(`Files cleanup failed (${ response.status }).`);
    }
  }
}
