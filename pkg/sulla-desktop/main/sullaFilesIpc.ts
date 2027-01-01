// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ipcMain as liveIpcMain, app, BrowserWindow, dialog, protocol, shell, webContents, type MessageBoxOptions, type OpenDialogOptions, type SaveDialogOptions, type WebContents } from 'electron';

import { getIpcMainProxy } from './ipcMain';
import { getStorageCleanupService } from './storageCleanup/StorageCleanupService';
import { getSullaFilesCaptureService } from './sullaFilesCapture';
import { importChatFiles, pickAndImportChatFiles } from './sullaFilesChatImport';
import { getSullaFilesClient } from './sullaFilesClient';
import { SullaFilesIpcProvider } from './SullaFilesIpcProvider';
import { getSullaFilesLinkService } from './sullaFilesLinkService';
import { getSullaFilesRootRegistry, isProtectedTrackedPath } from './sullaFilesRootRegistry';
import { getSullaFilesSourceGateway } from './sullaFilesSourceGateway';
import { getSullaFilesWatcher } from './sullaFilesWatcher';
import { getSullaFilesBackups } from './sullaFilesBackups';
import { getSullaFilesMountManager } from './sullaFilesMountManager';
import { getSullaFileProvider } from './sullaFileProvider';
import { FilesSyncV1 } from './cloud/filesSyncV1';
import { createUseCaseSuggestionIpcRegistrar } from './useCaseSuggestionIpc';
import {
  FilesAppSessionRegistry,
  getFilesAppTeardownBus,
} from './filesApp';
import { FilesAppBridgeService } from './filesApp/FilesAppBridgeService';
import { FilesAppIpcHandlers } from './filesApp/FilesAppIpcHandlers';

import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';
import { agentWindowFromSender, isAgentFilesSurfaceSender } from '@pkg/window/agentWindowTrust';

import type { SullaFilesIpcDesktop, SullaFilesIpcServices } from './SullaFilesIpcSupport';

/** Electron-backed desktop surface for the Files IPC handlers. */
export class SullaFilesIpcElectronDesktop implements SullaFilesIpcDesktop {
  ownerWindow(sender:WebContents):BrowserWindow | undefined { return agentWindowFromSender(sender) ?? undefined }
  showOpenDialog(owner:BrowserWindow | undefined, options:OpenDialogOptions, sender?:WebContents) { this.assertDesktopActionAvailable(sender); return owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options) }
  showSaveDialog(owner:BrowserWindow | undefined, options:SaveDialogOptions, sender?:WebContents) { this.assertDesktopActionAvailable(sender); return owner ? dialog.showSaveDialog(owner, options) : dialog.showSaveDialog(options) }
  showMessageBox(owner:BrowserWindow | undefined, options:MessageBoxOptions, sender?:WebContents) { this.assertDesktopActionAvailable(sender); return owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options) }
  openPath(target:string, sender?:WebContents):Promise<string> { this.assertDesktopActionAvailable(sender); return shell.openPath(target) }
  showItemInFolder(target:string, sender?:WebContents):void { this.assertDesktopActionAvailable(sender); shell.showItemInFolder(target) }
  startAccessingSecurityScopedResource(bookmark:string):() => void { return app.startAccessingSecurityScopedResource(bookmark) as () => void }
  userDataPath():string { return app.getPath('userData') }
  broadcast(channel:string, payload:unknown):void { for (const contents of webContents.getAllWebContents()) contents.send(channel, payload) }
  onceWillQuit(listener:() => void):void { app.once('will-quit', listener) }

  private assertDesktopActionAvailable(sender?:WebContents):void {
    if (sender && isAgentFilesSurfaceSender(sender)) throw new Error('Native desktop actions are not available on the hidden Files surface.');
  }
}

/** Resolves each Files collaborator from its provider at call time. */
export class SullaFilesIpcElectronServices implements SullaFilesIpcServices {
  watcher() { return getSullaFilesWatcher() }
  rootRegistry() { return getSullaFilesRootRegistry() }
  isProtectedTrackedPath(value:string):boolean { return isProtectedTrackedPath(value) }
  linkService() { return getSullaFilesLinkService() }
  capture() { return getSullaFilesCaptureService() }
  sourceGateway() { return getSullaFilesSourceGateway() }
  fileProvider() { return getSullaFileProvider() }
  mountManager() { return getSullaFilesMountManager() }
  backups() { return getSullaFilesBackups() }
  cloudSync() { return FilesSyncV1 }
  storageCleanup() { return getStorageCleanupService() }
}

/** Wires the Files IPC provider to Electron's ipcMain, dialogs, shell and Files services. */
export class SullaFilesIpcElectronRuntime {
  provider():SullaFilesIpcProvider {
    const logger = Logging.background;
    const ipcMain = getIpcMainProxy(logger);
    const filesAppSessions = new FilesAppSessionRegistry();

    return new SullaFilesIpcProvider({
      ipc:        { handle: (channel, listener) => ipcMain.handle(channel as any, listener as any) },
      rawIpc:     { handle: (channel, listener) => liveIpcMain.handle(channel, listener) },
      client:     getSullaFilesClient(),
      protocol,
      desktop:    new SullaFilesIpcElectronDesktop(),
      services:   new SullaFilesIpcElectronServices(),
      chatImport: { importChatFiles, pickAndImportChatFiles },
      logger,
      cachePath:  () => paths.cache,
      registerUseCaseSuggestions: (watcher, filesIpc) => createUseCaseSuggestionIpcRegistrar(
        (channel, handler) => filesIpc.handle(channel, handler as any),
        (channel, handler) => filesIpc.handle(channel, handler as any),
        watcher as Parameters<typeof createUseCaseSuggestionIpcRegistrar>[2],
      ).register(),
      filesAppSessionLookup: filesAppSessions,
      registerFilesApp: ({ api, previewTokens, previewFolderCache, rawIpc, desktop }) => {
        const bridge = new FilesAppBridgeService({
          api,
          previewTokens,
          previewFolderCache,
          sessions: filesAppSessions,
        });
        const handlers = new FilesAppIpcHandlers(bridge);

        handlers.register(rawIpc);

        const unsubscribeTeardown = getFilesAppTeardownBus().subscribe((reason) => {
          bridge.teardownAll(reason);
        });

        desktop.onceWillQuit(() => {
          unsubscribeTeardown();
          handlers.dispose();
          bridge.dispose();
        });
      },
    });
  }
}

/** Compatibility entry point imported by sullaEvents.ts. */
export function initSullaFilesIpc():void {
  new SullaFilesIpcElectronRuntime().provider().register();
}
