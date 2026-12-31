// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesListingPager } from '../../agent/files/FilesListingPager';
import { SpreadsheetCodecRegistry } from '../../pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { SheetDatabaseOpenerRegistry } from '../../agent/tools/files/spreadsheet/database/SheetDatabaseOpenerRegistry';

import type { SullaFilesIpcApi } from '../SullaFilesIpcSupport';
import type { SheetDatabase } from '../../shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetDbPageGrant } from '../../shared/spreadsheet/database/SheetDatabaseContracts';
import type { SpreadsheetDocument } from '../../shared/spreadsheet/SpreadsheetContracts';

interface FileListingEntry { id?:unknown; path?:unknown; mime?:unknown }
interface FileMetadata { id?:unknown; path?:unknown; collection_id?:unknown; current_version_id?:unknown; mime?:unknown }

export interface ResolvedSheetDbPageGrant {
  pageFileId:string;
  collectionId:string;
  workbookFileId:string;
  workbookPath:string;
  workbookVersionId:string;
  workbookMime:string;
  database:SheetDatabase;
  document:SpreadsheetDocument;
  grant:SheetDbPageGrant;
}

/** Resolves page authority by immutable Files id, then re-reads the owning workbook on every call. */
export class SheetDbPageGrantResolver {
  private readonly sourceFileByPageId = new Map<string, string>();

  constructor(
    private readonly api:SullaFilesIpcApi,
    private readonly codecs:SpreadsheetCodecRegistry,
    private readonly openers:SheetDatabaseOpenerRegistry,
  ) {}

  async resolve(collectionId:string, pageFileId:string):Promise<ResolvedSheetDbPageGrant> {
    if (!collectionId.trim() || !pageFileId.trim()) throw new Error('The connected page has no Files identity.');
    const cachedFileId = this.sourceFileByPageId.get(pageFileId);
    if (cachedFileId) {
      const resolved = await this.readWorkbookGrant(collectionId, cachedFileId, pageFileId);
      if (resolved) return resolved;
      this.sourceFileByPageId.delete(pageFileId);
    }

    const matches:ResolvedSheetDbPageGrant[] = [];
    for await (const entries of FilesListingPager.pages<FileListingEntry>(
      url => this.api.listingRequest(url),
      '/v1/files',
      { collectionId, trash:'false' },
    )) {
      for (const entry of entries) {
        const fileId = typeof entry.id === 'string' ? entry.id : '';
        const filePath = typeof entry.path === 'string' ? entry.path : '';
        if (!fileId || !/\.(?:xlsx|xlsm)$/i.test(filePath)) continue;
        const resolved = await this.readWorkbookGrant(collectionId, fileId, pageFileId);
        if (resolved) matches.push(resolved);
      }
    }
    if (matches.length !== 1) throw new Error(matches.length ? 'The connected page grant is ambiguous.' : 'No grant is bound to this page Files id.');
    const match = matches[0];
    this.sourceFileByPageId.set(pageFileId, match.workbookFileId);
    return match;
  }

  private async readWorkbookGrant(collectionId:string, fileId:string, pageFileId:string):Promise<ResolvedSheetDbPageGrant | null> {
    let metadata:FileMetadata;
    try {
      metadata = await this.api.json(`/v1/files/${ encodeURIComponent(fileId) }`);
    } catch { return null }
    if (metadata.collection_id !== collectionId || typeof metadata.path !== 'string') return null;
    const versionId = typeof metadata.current_version_id === 'string' ? metadata.current_version_id : '';
    if (!versionId) return null;
    let document:SpreadsheetDocument;
    try {
      const response = await this.api.client.stream(`/v1/files/${ encodeURIComponent(fileId) }/download?versionId=${ encodeURIComponent(versionId) }`);
      if (!response.ok) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      const opened = this.codecs.forFileName(metadata.path).open(bytes, metadata.path);
      if (!opened.ok) return null;
      document = opened.document;
    } catch { return null }
    let database:SheetDatabase;
    try { database = this.openers.open(document) }
    catch { return null }
    const grants = database.schema().pages.filter(grant => grant.pageFileId === pageFileId);
    if (!grants.length) return null;
    if (grants.length !== 1) throw new Error('The connected page has multiple grants in one workbook.');
    const grant = grants[0];
    if (!grant.pageFileId) throw new Error('A connected page grant must be bound to a Files id.');
    return {
      pageFileId,
      collectionId,
      workbookFileId:fileId,
      workbookPath:metadata.path,
      workbookVersionId:versionId,
      workbookMime:typeof metadata.mime === 'string' ? metadata.mime : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      database,
      document,
      grant,
    };
  }
}
