// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetDbPublicPageReceipt, SheetDbPublicPageRequest } from './SheetDbPageShareTypes';

export interface SheetDbPagePublicationPort {
  publishSheetDbPage?(input:SheetDbPublicPageRequest):Promise<SheetDbPublicPageReceipt>;
  unpublishSheetDbPage?(input:{ collectionId:string; grant:SheetDbPageGrant }):Promise<void>;
}

/** Sends only lookup identifiers; main re-resolves the current grant and builds its own snapshot. */
export class SheetDbPageShareController {
  constructor(
    private readonly files:SheetDbPagePublicationPort,
    private readonly collectionId:string,
  ) {}

  async publish(grant:SheetDbPageGrant):Promise<SheetDbPublicPageReceipt> {
    if (!this.files.publishSheetDbPage) throw new Error('Public sheet-page sharing is unavailable on this Files source.');
    return this.files.publishSheetDbPage({ collectionId:this.collectionId, pageFileId:grant.pageFileId, grantId:grant.id });
  }

  async revoke(grant:SheetDbPageGrant):Promise<void> {
    if (!this.files.unpublishSheetDbPage) throw new Error('Turning off public sheet-page sharing is unavailable on this Files source.');
    await this.files.unpublishSheetDbPage({ collectionId:this.collectionId, grant:this.plainGrant(grant) });
  }

  /** Vue hands us a reactive Proxy; Electron IPC structured-clones its payload and rejects Proxies. */
  private plainGrant(grant:SheetDbPageGrant):SheetDbPageGrant {
    return JSON.parse(JSON.stringify(grant)) as SheetDbPageGrant;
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
