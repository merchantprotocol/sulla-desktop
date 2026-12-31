// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetDbPublicPageReceipt, SheetDbPublicPageRequest } from './SheetDbPageShareTypes';

export interface SheetDbPagePublicationPort {
  publishSheetDbPage?(input:SheetDbPublicPageRequest):Promise<SheetDbPublicPageReceipt>;
  unpublishSheetDbPage?(input:{ collectionId:string; grant:SheetDbPageGrant }):Promise<void>;
}

/** Reads only the grant's rows and columns before asking the main process to publish a copy. */
export class SheetDbPageShareController {
  constructor(
    private readonly database:SheetDatabase,
    private readonly files:SheetDbPagePublicationPort,
    private readonly collectionId:string,
    private readonly title:string,
  ) {}

  async publish(grant:SheetDbPageGrant):Promise<SheetDbPublicPageReceipt> {
    if (!this.files.publishSheetDbPage) throw new Error('Public sheet-page sharing is unavailable on this Files source.');
    const table = this.database.schema().tables.find(candidate => candidate.sheetId === grant.sheetId);
    if (!table) throw new Error('The connected page sheet is no longer available.');
    const selected = new Set(grant.columnIds);
    if (selected.size !== grant.columnIds.length || !grant.columnIds.length || grant.columnIds.some(id => !table.columns.some(column => column.id === id))) {
      throw new Error('The connected page column grant is invalid.');
    }
    const rows = this.database.listRows(grant.sheetId, { columnIds:[...grant.columnIds], filters:grant.filters ?? [] });
    return this.files.publishSheetDbPage({ collectionId:this.collectionId, title:this.title, grant, columns:table.columns, rows });
  }

  async revoke(grant:SheetDbPageGrant):Promise<void> {
    if (!this.files.unpublishSheetDbPage) throw new Error('Turning off public sheet-page sharing is unavailable on this Files source.');
    await this.files.unpublishSheetDbPage({ collectionId:this.collectionId, grant });
  }
}

/** Debounces publish refreshes and coalesces a new committed version that lands mid-refresh. */
export class SheetDbPageRefreshScheduler {
  private timer:ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private pending = false;
  private disposed = false;

  constructor(private readonly refresh:() => Promise<void>, private readonly delayMs = 750) {}

  schedule():void {
    if (this.disposed) return;
    if (this.busy) { this.pending = true; return; }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.run(); }, this.delayMs);
  }

  dispose():void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async run():Promise<void> {
    this.timer = undefined;
    if (this.disposed || this.busy) return;
    this.busy = true;
    try { await this.refresh(); }
    finally {
      this.busy = false;
      if (this.pending) { this.pending = false; this.schedule(); }
    }
  }
}
