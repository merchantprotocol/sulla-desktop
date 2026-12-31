// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesListingPager } from '@pkg/agent/files/FilesListingPager';
import { SULLA_FILES_UUID } from '@pkg/main/SullaFilesIpcSupport';
import { FilesApiError, type SullaFilesClient } from '@pkg/main/sullaFilesClient';
import type { LinkService, ShareLink } from '@pkg/main/sullaFilesLinkService';
import { SheetDbPublishedPageCopyBuilder, type SheetDbPublishedPageInput } from './SheetDbPublishedPageCopyBuilder';

import type { SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export interface SheetDbPublicPageRequest extends SheetDbPublishedPageInput {
  collectionId:string;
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

/** Publishes only a grant-projected HTML snapshot through the existing public-link service. */
export class SheetDbPublicPagePublisher {
  constructor(
    private readonly files:SullaFilesClient,
    private readonly resolveLinks:() => Pick<LinkService, 'create' | 'list' | 'revoke' | 'update'>,
    private readonly copies = new SheetDbPublishedPageCopyBuilder(),
  ) {}

  async publish(input:SheetDbPublicPageRequest):Promise<SheetDbPublicPageReceipt> {
    this.validate(input);
    const bytes = this.copies.build(input);
    const publishedPath = input.grant.publicLink?.publishedPath ?? this.pathFor(input.grant);
    if (publishedPath !== this.pathFor(input.grant)) throw new Error('Published copy path does not match the page grant.');
    const file = await this.writeCopy(input.collectionId, publishedPath, input.grant.publicLink?.publishedFileId, bytes);
    const links = this.resolveLinks();
    const existing = input.grant.publicLink?.linkId
      ? (await links.list()).find(link => link.id === input.grant.publicLink?.linkId)
      : undefined;
    let link:ShareLink;
    if (existing && !existing.revokedAt) {
      if (existing.targetId !== file.id || existing.targetType !== 'file') throw new Error('The page link does not point at its generated copy.');
      // The existing Files contract refreshes a stored Cloud copy when keepAvailable flips false→true.
      // Keeping the link id preserves its URL while uploading the newly generated HTML snapshot.
      await links.update(existing.id, { keepAvailable:false });
      link = await links.update(existing.id, { mode:'view', keepAvailable:true, displaySharerName:false });
    } else {
      link = await links.create({ fileId:file.id, mode:'view', keepAvailable:true, displaySharerName:false, assetKind:'file' });
    }
    if (!link.url) throw new Error('Files did not return a public URL for the published page.');
    return { linkId:link.id, url:link.url, publishedFileId:file.id, publishedPath };
  }

  async revoke(input:{ grant:SheetDbPageGrant; collectionId:string }):Promise<void> {
    if (!SULLA_FILES_UUID.test(input.collectionId)) throw new Error('A valid Files collection is required to revoke this page.');
    this.validateGrant(input.grant);
    const links = this.resolveLinks();
    const link = input.grant.publicLink?.linkId
      ? (await links.list()).find(candidate => candidate.id === input.grant.publicLink?.linkId)
      : undefined;
    const fileId = input.grant.publicLink?.publishedFileId ?? link?.targetId;
    if (link && !link.revokedAt) await links.revoke(link.id);
    if (fileId) await this.removeCopy(fileId, input.collectionId, input.grant.publicLink?.publishedPath ?? this.pathFor(input.grant));
  }

  private validate(input:SheetDbPublicPageRequest):void {
    if (!SULLA_FILES_UUID.test(input.collectionId)) throw new Error('A valid Files collection is required to publish this page.');
    this.validateGrant(input.grant);
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('A page title is required.');
    if (!Array.isArray(input.columns) || !Array.isArray(input.rows)) throw new Error('A filtered sheet snapshot is required.');
  }

  private validateGrant(grant:SheetDbPageGrant):void {
    if (!grant || !SULLA_FILES_UUID.test(grant.id) || !grant.pagePath?.trim() || !grant.sheetId?.trim()) throw new Error('The connected page grant is invalid.');
    if (!Array.isArray(grant.columnIds) || grant.columnIds.length === 0) throw new Error('The page has no granted columns.');
    if (grant.publicLink?.publishedPath && grant.publicLink.publishedPath !== this.pathFor(grant)) throw new Error('The published copy path does not match the page grant.');
    if (grant.publicLink?.publishedFileId && !SULLA_FILES_UUID.test(grant.publicLink.publishedFileId)) throw new Error('The published copy id is invalid.');
  }

  private pathFor(grant:SheetDbPageGrant):string {
    return `.sulla-published-pages/${ grant.id }.html`;
  }

  private async writeCopy(collectionId:string, path:string, knownId:string | undefined, bytes:Uint8Array):Promise<{id:string}> {
    const current = knownId ? await this.fileById(knownId, collectionId, path) : await this.fileByPath(collectionId, path);
    if (current) {
      if (!current.current_version_id) throw new Error('The previous public copy has no current Files version.');
      const query = new URLSearchParams({ collectionId, path, baseVersionId:String(current.current_version_id), message:'Refresh published sheet page' });
      const response = await this.files.request(`/v1/files/upload?${ query }`, {
        method:'PUT',
        headers:{ 'content-type':'text/html; charset=utf-8', 'x-sulla-expected-bytes':String(bytes.byteLength) },
        body:Buffer.from(bytes),
      });
      if (response.status === 409) throw new Error('The published page changed elsewhere; reload its sharing settings and retry.');
      if (!response.ok) throw new Error(`Files could not refresh the public page copy (${ response.status }).`);
      return { id:String(current.id) };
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

  private async fileById(fileId:string, collectionId:string, path:string):Promise<FilesPageRecord | undefined> {
    const record = await this.files.json<FilesPageRecord>(`/v1/files/${ encodeURIComponent(fileId) }`);
    if (record.collection_id !== collectionId || record.path !== path) throw new Error('The stored public copy no longer matches its grant.');
    return record;
  }

  private async fileByPath(collectionId:string, path:string):Promise<FilesPageRecord | undefined> {
    const parentPath = path.split('/').slice(0, -1).join('/');
    for await (const page of FilesListingPager.pages<FilesPageRecord>(url => this.files.request(url), '/v1/files', { collectionId, path:parentPath, children:'true', trash:'false' })) {
      const match = page.find(record => record.path === path);
      if (match) return match;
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
}
