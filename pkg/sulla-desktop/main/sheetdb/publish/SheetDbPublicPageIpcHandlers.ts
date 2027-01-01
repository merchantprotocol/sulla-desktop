// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { isAgentWindowSender } from '@pkg/window/agentWindowTrust';
import { SheetDbPublicPagePublisher, type SheetDbPublicPageRequest } from './SheetDbPublicPagePublisher';
import { SheetDbPageGrantResolver } from '../SheetDbPageGrantResolver';
import { OoxmlSpreadsheetCodec } from '@pkg/shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { SpreadsheetCodecRegistry } from '@pkg/pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { SheetDatabaseOpenerRegistry } from '@pkg/agent/tools/files/spreadsheet/database/SheetDatabaseOpenerRegistry';
import { WorkbookSheetDatabaseOpener } from '@pkg/shared/spreadsheet/database/WorkbookSheetDatabaseOpener';

import type { SullaFilesIpcRegistrar } from '@pkg/main/SullaFilesIpcSupport';
import { SullaFilesIpcApi } from '@pkg/main/SullaFilesIpcSupport';
import type { SullaFilesClient } from '@pkg/main/sullaFilesClient';
import type { LinkService } from '@pkg/main/sullaFilesLinkService';
import type { SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { IpcMainInvokeEvent } from 'electron';

/** Trusted Files-renderer IPC for generated sheet-page copies. */
export class SheetDbPublicPageIpcHandlers {
  private readonly grants:SheetDbPageGrantResolver;

  constructor(
    private readonly files:SullaFilesClient,
    private readonly resolveLinks:() => LinkService,
  ) {
    this.grants = new SheetDbPageGrantResolver(
      new SullaFilesIpcApi(files),
      new SpreadsheetCodecRegistry([new OoxmlSpreadsheetCodec()]),
      new SheetDatabaseOpenerRegistry(new WorkbookSheetDatabaseOpener()),
    );
  }

  register(ipc:SullaFilesIpcRegistrar):void {
    ipc.handle('files-ui:publish-sheet-page', (event, input:SheetDbPublicPageRequest) => {
      this.requireTrustedSender(event);
      return this.publisher().publish(input);
    });
    ipc.handle('files-ui:revoke-sheet-page', (event, input:{ grant:SheetDbPageGrant; collectionId:string }) => {
      this.requireTrustedSender(event);
      return this.publisher().revoke(input);
    });
  }

  private publisher():SheetDbPublicPagePublisher {
    return new SheetDbPublicPagePublisher(this.files, this.resolveLinks, this.grants);
  }

  private requireTrustedSender(event:IpcMainInvokeEvent):void {
    if (!isAgentWindowSender(event.sender) || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted sheet-page sharing sender.');
  }
}
