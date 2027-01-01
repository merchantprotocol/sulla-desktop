// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Electron from 'electron';

import { SullaFilesIpcBrowseHandlers } from './SullaFilesIpcBrowseHandlers';
import { SullaFilesIpcDownloadService } from './SullaFilesIpcDownloadService';
import { SullaFilesIpcLiveHandlers } from './SullaFilesIpcLiveHandlers';
import { SullaFilesIpcMediaService } from './SullaFilesIpcMediaService';
import { SullaFilesIpcNativeSourceHandlers } from './SullaFilesIpcNativeSourceHandlers';
import { SullaFilesIpcOpenedCopyService } from './SullaFilesIpcOpenedCopyService';
import { SullaFilesIpcOperationHandlers } from './SullaFilesIpcOperationHandlers';
import { SullaFilesIpcSpreadsheetHandlers } from './SullaFilesIpcSpreadsheetHandlers';
import { SheetDbPublicPageIpcHandlers } from './sheetdb/publish/SheetDbPublicPageIpcHandlers';
import { SheetDbPageBridgeService } from './sheetdb/SheetDbPageBridgeService';
import { SheetDbPageGrantResolver } from './sheetdb/SheetDbPageGrantResolver';
import { FilesPreviewFolderIndexCache } from './FilesPreviewFolderIndexCache';
import { FilesPreviewTokenRegistry } from './FilesPreviewTokenRegistry';
import { SullaFilesIpcPreviewService, type FilesAppPreviewSessionLookup } from './SullaFilesIpcPreviewService';
import { SullaFilesIpcPreviewReadService } from './SullaFilesIpcPreviewReadService';
import { SullaFilesIpcOriginalRevealService } from './SullaFilesIpcOriginalRevealService';
import { InlineHtmlPreviewSessionPolicy } from './InlineHtmlPreviewSessionPolicy';
import { SullaFilesIpcReferenceHandlers } from './SullaFilesIpcReferenceHandlers';
import { SullaFilesIpcSettingsHandlers } from './SullaFilesIpcSettingsHandlers';
import { SullaFilesIpcSharingHandlers } from './SullaFilesIpcSharingHandlers';
import { SullaFilesIpcApi } from './SullaFilesIpcSupport';
import { SullaFilesIpcUploadHandlers } from './SullaFilesIpcUploadHandlers';
import { SullaFilesIpcUploadService } from './SullaFilesIpcUploadService';
import { OrgFilesDesktopRuntime } from './cloud/orgFiles/OrgFilesDesktopRuntime';
import { openUrlInApp } from '@pkg/window';
import { INLINE_HTML_PREVIEW_PARTITION } from '@pkg/shared/inlineHtmlPreview';
import { CHAT_PANE_WEB_PARTITION } from '@pkg/shared/chatPaneWeb';
import { INTEGRATION_PANEL_GUEST_PARTITION } from '@pkg/shared/integrationPanelGuest';
import { OoxmlSpreadsheetCodec } from '@pkg/shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { SpreadsheetCodecRegistry } from '@pkg/pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { SheetDatabaseOpenerRegistry } from '@pkg/agent/tools/files/spreadsheet/database/SheetDatabaseOpenerRegistry';
import { WorkbookSheetDatabaseOpener } from '@pkg/shared/spreadsheet/database/WorkbookSheetDatabaseOpener';
import { AgentFilesSurfaceChannelPolicy, isAgentFilesSurfaceSender } from '@pkg/window/agentWindowTrust';

import type { Protocol } from 'electron';
import type { SullaFilesClient } from './sullaFilesClient';
import type { SullaFilesChatImport, SullaFilesIpcDesktop, SullaFilesIpcLogger, SullaFilesIpcRegistrar, SullaFilesIpcServices } from './SullaFilesIpcSupport';

export interface SullaFilesAppRegistrationContext {
  api:                SullaFilesIpcApi;
  previewTokens:      FilesPreviewTokenRegistry;
  previewFolderCache: FilesPreviewFolderIndexCache;
  rawIpc:             SullaFilesIpcRegistrar;
  desktop:            SullaFilesIpcDesktop;
  logger:             SullaFilesIpcLogger;
}

export interface SullaFilesIpcProviderDependencies {
  /** Logged ipcMain proxy used by every typed Files channel. */
  ipc:SullaFilesIpcRegistrar;
  /** Raw Electron ipcMain: live co-editing channels are registered outside the proxy. */
  rawIpc:SullaFilesIpcRegistrar;
  client:SullaFilesClient;
  protocol:Protocol;
  desktop:SullaFilesIpcDesktop;
  services:SullaFilesIpcServices;
  chatImport:SullaFilesChatImport;
  logger:SullaFilesIpcLogger;
  cachePath:() => string;
  registerUseCaseSuggestions(watcher:ReturnType<SullaFilesIpcServices['watcher']>, ipc:SullaFilesIpcRegistrar):void;
  filesAppSessionLookup?:FilesAppPreviewSessionLookup;
  registerFilesApp?(context:SullaFilesAppRegistrationContext):void;
}

/**
 * Builds the Files IPC handler classes and registers every channel once.
 * Side-effect order matches the original procedural initializer: watcher,
 * use-case suggestions, File Provider start, feed/operations, media protocol,
 * mount-manager broadcast, then the remaining channels.
 */
export class SullaFilesIpcProvider {
  constructor(private readonly deps:SullaFilesIpcProviderDependencies) {}

  register():void {
    const { client, protocol, desktop, services, chatImport, logger } = this.deps;
    const ipc = this.guardSurfaceChannels(this.deps.ipc);
    const rawIpc = this.guardSurfaceChannels(this.deps.rawIpc);
    const watcher = services.watcher();
    ipc.handle('files-ui:create-org-collection', (_event, input:{ orgId?:string; orgName?:string; name:string }) =>
      OrgFilesDesktopRuntime.current().createCollection(input));
    const api = new SullaFilesIpcApi(client);
    const upload = new SullaFilesIpcUploadService(client);
    const media = new SullaFilesIpcMediaService(protocol, client);
    const previewTokens = new FilesPreviewTokenRegistry();
    const previewFolderCache = new FilesPreviewFolderIndexCache();
    const preview = new SullaFilesIpcPreviewService(
      protocol,
      api,
      previewTokens,
      undefined,
      undefined,
      undefined,
      this.deps.filesAppSessionLookup,
      previewFolderCache,
    );
    const previewSession = Electron.session.fromPartition(INLINE_HTML_PREVIEW_PARTITION, { cache: false });
    new InlineHtmlPreviewSessionPolicy(
      previewSession,
      Electron.app,
      openUrlInApp,
      url => preview.allowsCapabilityOrigin(url),
      INLINE_HTML_PREVIEW_PARTITION,
      logger,
    ).install();
    // The chat pane's browser: public web pages as top-level guests, same isolation, its own in-memory session.
    // It keeps an HTTP cache for browsing (back/forward, reloads); the partition is not `persist:`, so it lives in memory only.
    new InlineHtmlPreviewSessionPolicy(
      Electron.session.fromPartition(CHAT_PANE_WEB_PARTITION),
      Electron.app,
      openUrlInApp,
      () => false,
      CHAT_PANE_WEB_PARTITION,
      logger,
      undefined,
      InlineHtmlPreviewSessionPolicy.PUBLIC_WEB,
    ).install();
    // Plugin integration panels use a separate in-memory session with no network, permissions,
    // downloads, popups, preload or Node integration. Their CSP-wrapped HTML is the only source.
    new InlineHtmlPreviewSessionPolicy(
      Electron.session.fromPartition(INTEGRATION_PANEL_GUEST_PARTITION, { cache: false }),
      Electron.app,
      openUrlInApp,
      () => false,
      INTEGRATION_PANEL_GUEST_PARTITION,
      logger,
      undefined,
      InlineHtmlPreviewSessionPolicy.INTEGRATION_PANEL,
    ).install();
    const previewRead = new SullaFilesIpcPreviewReadService(api);
    const sheetPageBridge = new SheetDbPageBridgeService(
      api,
      previewTokens,
      new SheetDbPageGrantResolver(
        api,
        new SpreadsheetCodecRegistry([new OoxmlSpreadsheetCodec()]),
        new SheetDatabaseOpenerRegistry(new WorkbookSheetDatabaseOpener()),
      ),
    );
    sheetPageBridge.register(ipc);
    try { sheetPageBridge.initialize(protocol) } catch (error) { logger.error('Connected sheet page SDK protocol failed to initialize:', error) }
    try { sheetPageBridge.initialize(previewSession.protocol) } catch (error) { logger.error('Isolated connected sheet page SDK protocol failed to initialize:', error) }
    desktop.onceWillQuit(() => sheetPageBridge.dispose());
    this.deps.registerUseCaseSuggestions(watcher, ipc);
    void services.fileProvider().start();
    desktop.onceWillQuit(() => { void services.fileProvider().stop() });

    const browse = new SullaFilesIpcBrowseHandlers(api, previewFolderCache);
    const operations = new SullaFilesIpcOperationHandlers(api, previewFolderCache);
    const spreadsheets = new SullaFilesIpcSpreadsheetHandlers(api, previewFolderCache);
    browse.registerFeed(ipc);
    operations.registerOperations(ipc);
    spreadsheets.register(ipc);
    try { media.initialize() } catch (error) { logger.error('Files media protocol failed to initialize:', error) }
    try { preview.initialize() } catch (error) { logger.error('Files HTML preview protocol failed to initialize:', error) }
    try { preview.initialize(previewSession.protocol) } catch (error) { logger.error('Isolated Files HTML preview protocol failed to initialize:', error) }
    const mountManager = services.mountManager();
    mountManager.on('changed', status => desktop.broadcast('files-ui:native-runtime-changed', status));
    ipc.handle('files-ui:native-runtime', () => mountManager.status());

    const copies = new SullaFilesIpcOpenedCopyService(api, desktop, this.deps.cachePath);
    const reveal = new SullaFilesIpcOriginalRevealService(services, copies, desktop);
    const downloads = new SullaFilesIpcDownloadService(api, desktop, copies);
    const sharing = new SullaFilesIpcSharingHandlers(api, services, upload);
    const references = new SullaFilesIpcReferenceHandlers({ api, desktop, services, upload, copies, reveal, downloads, chatImport, logger });
    const settings = new SullaFilesIpcSettingsHandlers(api, services, desktop);
    const uploads = new SullaFilesIpcUploadHandlers(api, upload, media, desktop, logger, previewFolderCache);

    browse.register(ipc);
    preview.register(ipc);
    previewRead.register(ipc);
    new SullaFilesIpcLiveHandlers(api).register(rawIpc);
    this.deps.registerFilesApp?.({ api, previewTokens, previewFolderCache, rawIpc, desktop, logger });
    operations.register(ipc);
    sharing.register(ipc);
    references.registerChat(ipc);
    sharing.registerLinks(ipc);
    new SheetDbPublicPageIpcHandlers(client, () => services.linkService()).register(ipc);
    settings.registerRoots(ipc);
    settings.registerBackups(ipc);
    browse.registerFolders(ipc);
    settings.registerCloudBackup(ipc);
    settings.registerStorageCleanup(ipc);
    references.registerLocal(ipc);
    uploads.registerMedia(ipc);
    new SullaFilesIpcNativeSourceHandlers(api, services, mountManager, desktop).register(ipc);
    uploads.registerPaths(ipc);
  }

  private guardSurfaceChannels(registrar:SullaFilesIpcRegistrar):SullaFilesIpcRegistrar {
    return {
      handle: (channel, listener) => registrar.handle(channel, (event, ...args) => {
        if (isAgentFilesSurfaceSender(event.sender)
          && (event.senderFrame !== event.sender.mainFrame || !AgentFilesSurfaceChannelPolicy.allows(channel))) {
          throw new Error('This IPC channel is not available on the hidden Files surface.');
        }
        return listener(event, ...args);
      }),
    };
  }
}
