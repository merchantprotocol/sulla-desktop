// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesListingPager } from '@pkg/agent/files/FilesListingPager';
import { SULLA_FILES_UUID } from '@pkg/main/SullaFilesIpcSupport';
import { FilesApiError, type SullaFilesClient } from '@pkg/main/sullaFilesClient';
import type { LinkService, ShareLink } from '@pkg/main/sullaFilesLinkService';
import { SheetDbPageGrantResolver, type ResolvedSheetDbPageGrant } from '../SheetDbPageGrantResolver';
import { SheetDbPublishedPageCopyBuilder } from './SheetDbPublishedPageCopyBuilder';

import type { SheetDbActor, SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export interface SheetDbPublicPageRequest {
  collectionId:string;
  /** Main uses these identifiers only to re-resolve the live grant from Files. */
  pageFileId:string;
  grantId:string;
}

export interface SheetDbPublicPageReceipt {
  linkId:string;
  url:string;
  publishedFileId:string;
  publishedPath:string;
}

interface FilesPageRecord {
  id?:unknown;
  path?:unknown;
  collection_id?:unknown;
  current_version_id?:unknown;
}

/** Publishes a main-process snapshot resolved from the current workbook grant. */
export class SheetDbPublicPagePublisher {
  constructor(
    private readonly files:SullaFilesClient,
    private readonly resolveLinks:() => Pick<LinkService, 'create' | 'list' | 'revoke' | 'update'>,
    private readonly grants:SheetDbPageGrantResolver,
    private readonly copies = new SheetDbPublishedPageCopyBuilder(),
  ) {}

  async publish(input:SheetDbPublicPageRequest):Promise<SheetDbPublicPageReceipt> {
    const resolved = await this.resolveGrant(input.collectionId, input.pageFileId, input.grantId);
    const grant = resolved.grant;
    const table = resolved.database.schema().tables.find(candidate => candidate.sheetId === grant.sheetId);
    if (!table || !resolved.database.isTable(grant.sheetId)) throw new Error('The connected page sheet is no longer a database table.');
    const bytes = this.copies.build({
      title:this.titleFor(grant),
      grant,
      columns:table.columns,
      rows:resolved.database.listRows(grant.sheetId, { columnIds:grant.columnIds, filters:grant.filters ?? [] }),
    });
    const publishedPath = this.pathFor(grant);
    let publishedFileId:string | undefined;
    try {
      const file = await this.writeCopy(input.collectionId, publishedPath, grant.publicLink?.publishedFileId, bytes);
      publishedFileId = file.id;
      const link = await this.ensureLink(file.id, grant.publicLink?.linkId);
      const nextGrant:SheetDbPageGrant = {
        ...grant,
        publicLink:{ enabled:true, linkId:link.id, publishedFileId:file.id, publishedPath },
      };
      await this.persistGrant(resolved, nextGrant);
      return { linkId:link.id, url:link.url, publishedFileId:file.id, publishedPath };
    }
    catch (error) {
      try { await this.removePublishedArtifacts(input.collectionId, publishedPath, publishedFileId, grant.publicLink?.linkId); }
      catch (cleanupError) {
        throw new Error(`Publishing failed and its link/copy cleanup also failed: ${ this.errorMessage(cleanupError) }`);
      }
      throw error;
    }
  }

  async revoke(input:{ grant:SheetDbPageGrant; collectionId:string }):Promise<void> {
    const resolved = await this.resolveGrant(input.collectionId, input.grant.pageFileId, input.grant.id);
    const grant = resolved.grant;
    await this.removePublishedArtifacts(
      input.collectionId,
      this.pathFor(grant),
      grant.publicLink?.publishedFileId,
      grant.publicLink?.linkId,
    );
    await this.persistGrant(resolved, { ...grant, publicLink:{ enabled:false } });
  }

  private async resolveGrant(collectionId:string, pageFileId:string, grantId:string):Promise<ResolvedSheetDbPageGrant> {
    if (!SULLA_FILES_UUID.test(collectionId)) throw new Error('A valid Files collection is required for public page sharing.');
    if (!SULLA_FILES_UUID.test(pageFileId) || !SULLA_FILES_UUID.test(grantId)) throw new Error('A valid connected page grant reference is required.');
    const resolved = await this.grants.resolve(collectionId, pageFileId);
    if (resolved.grant.id !== grantId) throw new Error('The connected page grant changed. Reload its sharing settings and retry.');
    return resolved;
  }

  private async ensureLink(fileId:string, preferredLinkId?:string):Promise<ShareLink> {
    const links = this.resolveLinks();
    const matching = (await links.list()).filter(link => link.targetType === 'file' && link.targetId === fileId);
    const live = matching.filter(link => !link.revokedAt);
    const existing = live.find(link => link.id === preferredLinkId) ?? live[0];
    let link:ShareLink;
    if (existing) {
      await links.update(existing.id, { keepAvailable:false });
      link = await links.update(existing.id, { mode:'view', keepAvailable:true, displaySharerName:false });
    }
    else {
      link = await links.create({ fileId, mode:'view', keepAvailable:true, displaySharerName:false, assetKind:'file' });
    }
    if (!link.url || link.targetType !== 'file' || link.targetId !== fileId) throw new Error('Files did not return a valid public link for the generated page copy.');
    for (const duplicate of live) if (duplicate.id !== link.id) await links.revoke(duplicate.id);
    return link;
  }

  private async persistGrant(resolved:ResolvedSheetDbPageGrant, grant:SheetDbPageGrant):Promise<void> {
    const actor:SheetDbActor = {
      kind:'person',
      id:`page-share:${ grant.pageFileId }`,
      name:this.titleFor(grant),
    };
    const results = resolved.database.apply([{ op:'save-page-grant', grant }], actor);
    const result = results[0];
    if (!result?.ok) throw new Error(!result ? 'The workbook could not update the page grant.' : result.reason);
    const saved = resolved.document.save();
    if (!saved.ok) throw new Error(`The workbook refused the public page grant: ${ saved.blocked.map(issue => issue.reason).join('; ') }`);
    if (saved.unchanged) return;
    const query = new URLSearchParams({
      collectionId:resolved.collectionId,
      path:resolved.workbookPath,
      baseVersionId:resolved.workbookVersionId,
      message:'Update connected page public sharing',
    });
    const response = await this.files.request(`/v1/files/upload?${ query }`, {
      method:'PUT',
      headers:{ 'content-type':resolved.workbookMime, 'x-sulla-expected-bytes':String(saved.bytes.byteLength) },
      body:Buffer.from(saved.bytes),
    });
    if (response.status === 409) throw new Error('The sheet changed elsewhere. Reload before changing public sharing.');
    const resultBody = await response.json().catch(() => ({})) as { current_version_id?:unknown; currentVersionId?:unknown; error?:unknown };
    if (!response.ok) throw new Error(typeof resultBody.error === 'string' ? resultBody.error : `Files save failed (${ response.status }).`);
    const versionId = resultBody.current_version_id ?? resultBody.currentVersionId;
    if (typeof versionId !== 'string' || !versionId) throw new Error('Files did not return a version for the public page grant update.');
  }

  private async writeCopy(collectionId:string, path:string, knownId:string | undefined, bytes:Uint8Array):Promise<{id:string}> {
    let current:FilesPageRecord | undefined;
    if (knownId) {
      try { current = await this.fileById(knownId, collectionId, path); }
      catch (error) {
        if (!(error instanceof FilesApiError) || error.status !== 404) throw error;
      }
    }
    current ??= await this.fileByPath(collectionId, path);
    if (current) {
      if (!current.current_version_id || typeof current.id !== 'string') throw new Error('The previous public copy has no current Files version.');
      const query = new URLSearchParams({ collectionId, path, baseVersionId:String(current.current_version_id), message:'Refresh published sheet page' });
      const response = await this.files.request(`/v1/files/upload?${ query }`, {
        method:'PUT',
        headers:{ 'content-type':'text/html; charset=utf-8', 'x-sulla-expected-bytes':String(bytes.byteLength) },
        body:Buffer.from(bytes),
      });
      if (response.status === 409) throw new Error('The published page changed elsewhere; reload its sharing settings and retry.');
      if (!response.ok) throw new Error(`Files could not refresh the public page copy (${ response.status }).`);
      return { id:current.id };
    }
    const query = new URLSearchParams({ collectionId, path });
    const response = await this.files.request(`/v1/files/import?${ query }`, {
      method:'PUT',
      headers:{ 'content-type':'text/html; charset=utf-8', 'x-sulla-expected-bytes':String(bytes.byteLength) },
      body:Buffer.from(bytes),
    });
    if (!response.ok) throw new Error(`Files could not create the public page copy (${ response.status }).`);
    const record = await response.json() as FilesPageRecord;
    if (typeof record.id !== 'string') throw new Error('Files did not return an id for the generated page copy.');
    return { id:record.id };
  }

  private async removePublishedArtifacts(collectionId:string, path:string, knownFileId?:string, knownLinkId?:string):Promise<void> {
    const file = await this.fileByPath(collectionId, path);
    const fileIds = new Set<string>();
    if (file && typeof file.id === 'string') fileIds.add(file.id);
    const links = this.resolveLinks();
    const allLinks = await links.list();
    const matches = allLinks.filter(link => link.targetType === 'file' && (
      (link.targetId !== undefined && fileIds.has(link.targetId)) || (link.id === knownLinkId && (!knownFileId || link.targetId === knownFileId))
    ));
    for (const link of matches) if (!link.revokedAt) await links.revoke(link.id);
    if (file && typeof file.id === 'string') await this.removeCopy(file.id, collectionId, path);
  }

  private validateCopy(record:FilesPageRecord, collectionId:string, path:string):void {
    if (record.collection_id !== collectionId || record.path !== path) throw new Error('The stored public copy no longer matches its grant.');
  }

  private async fileById(fileId:string, collectionId:string, path:string):Promise<FilesPageRecord | undefined> {
    const record = await this.files.json<FilesPageRecord>(`/v1/files/${ encodeURIComponent(fileId) }`);
    this.validateCopy(record, collectionId, path);
    return record;
  }

  private async fileByPath(collectionId:string, path:string):Promise<FilesPageRecord | undefined> {
    const parentPath = path.split('/').slice(0, -1).join('/');
    for await (const page of FilesListingPager.pages<FilesPageRecord>(url => this.files.request(url), '/v1/files', { collectionId, path:parentPath, children:'true', trash:'false' })) {
      const match = page.find(record => record.path === path);
      if (match) {
        return match;
      }
    }
    return undefined;
  }

  private async removeCopy(fileId:string, collectionId:string, path:string):Promise<void> {
    const record = await this.fileById(fileId, collectionId, path).catch(error => {
      if (error instanceof FilesApiError && error.status === 404) return undefined;
      throw error;
    });
    if (!record) return;
    const response = await this.files.request(`/v1/files/${ encodeURIComponent(fileId) }`, { method:'DELETE' });
    if (!response.ok && response.status !== 404) throw new Error(`The public link was revoked, but Files could not delete its generated copy (${ response.status }).`);
  }

  private pathFor(grant:SheetDbPageGrant):string {
    return `.sulla-published-pages/${ grant.id }.html`;
  }

  private titleFor(grant:SheetDbPageGrant):string {
    return grant.pagePath.split(/[\\/]/).filter(Boolean).at(-1) ?? 'Shared page';
  }

  private errorMessage(error:unknown):string { return error instanceof Error ? error.message : String(error) }
}
