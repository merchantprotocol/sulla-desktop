// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => {
  const previewSession = {
    protocol: { isProtocolHandled: vi.fn(() => false), handle: vi.fn() },
    webRequest: { onBeforeRequest: vi.fn() },
    on: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    resolveHost: vi.fn(async() => ({ endpoints: [] })),
  };
  return {
    app: { on: vi.fn() },
    previewSession,
    fromPartition: vi.fn(() => previewSession),
  };
});
vi.mock('electron', () => ({ default: { app: electronMocks.app, session: { fromPartition: electronMocks.fromPartition } } }));
vi.mock('@pkg/window', () => ({ openUrlInApp: vi.fn() }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } } }));
vi.mock('./sullaFilesWatcher', () => ({ getSullaFilesWatcher: vi.fn() }));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));
// Hidden Files surfaces are marked by a test flag; the real channel allowlist is kept.
vi.mock('@pkg/window/agentWindowTrust', async(importOriginal) => ({
  ...(await importOriginal<typeof import('@pkg/window/agentWindowTrust')>()),
  isAgentFilesSurfaceSender: (sender: any) => sender?.hiddenSurface === true,
}));

import { SullaFilesIpcProvider, type SullaFilesIpcProviderDependencies } from './SullaFilesIpcProvider';

// The proxied channels registered by the current Files IPC provider.
const PROXIED_CHANNELS = [
  'files-ui:watch',
  'sulla-files:folders',
  'sulla-files:operation-capabilities',
  'sulla-files:folder-operation-state',
  'sulla-files:operation-submit',
  'sulla-files:operation-status',
  'sulla-files:operation-cancel',
  'sulla-files:operation-retry',
  'sulla-files:operation-undo',
  'files-ui:native-runtime',
  'sulla-files:collections',
  'sulla-files:list',
  'sulla-files:list-page',
  'sulla-files:recent',
  'sulla-files:stats',
  'sulla-files:folder-summary',
  'sulla-files:create-empty-file',
  'sulla-files:search',
  'sulla-files:reindex',
  'sulla-files:stars',
  'sulla-files:set-star',
  'sulla-files:operate',
  'sulla-files:metadata',
  'sulla-files:history',
  'sulla-files:preview',
  'sulla-files:preview-read',
  'sulla-files:preview-read-cancel',
  'sulla-files:save-content',
  'sulla-files:upload',
  'sulla-files:trash',
  'sulla-files:trash-list',
  'sulla-files:trash-restore',
  'sulla-files:trash-purge',
  'sulla-files:restore-version',
  'sulla-files:lifecycle',
  'sulla-files:checkout',
  'sulla-files:checkin',
  'sulla-files:publish',
  'sulla-files:retention',
  'sulla-files:record-lock',
  'sulla-files:record-unlock',
  'sulla-files:disposal-review',
  'sulla-files:shares',
  // Spreadsheet grid editor (Epic B): binary saves and journal watches.
  'sulla-files:spreadsheet-save-bytes',
  'sulla-files:spreadsheet-watch-start',
  'sulla-files:spreadsheet-watch-stop',
  'sulla-files:share',
  'sulla-files:unshare',
  'sulla-files:file-shares',
  'sulla-files:share-file',
  'sulla-files:update-file-share',
  'sulla-files:unshare-file',
  'sulla-files:members',
  'sulla-files:keep',
  'sulla-files:keep-conflict-copies',
  'files-ui:capabilities',
  'files-ui:residency-status',
  'files-ui:set-residency',
  'files-ui:recent-references',
  'files-ui:pick-reference',
  'files-ui:chat-inventory',
  'files-ui:reference-content',
  'files-ui:capture-screenshot',
  'files-ui:toggle-recording',
  'files-ui:create-link',
  'files-ui:create-org-collection',
  'files-ui:list-links',
  'files-ui:revoke-link',
  'files-ui:update-link',
  'files-ui:set-link-keep',
  'files-ui:restore-link',
  'files-ui:link-activity',
  'files-ui:status',
  'files-preferences:list-roots',
  'files-preferences:add-root',
  'files-preferences:update-root',
  'files-preferences:remove-root',
  'files-preferences:file-provider-status',
  'files-preferences:set-file-provider',
  'files-ui:list-roots',
  'files-ui:add-root',
  'files-ui:remove-root',
  'files-backups:list',
  'files-backups:add',
  'files-backups:remove',
  'files-backups:run',
  'files-storage-cleanup:inventory',
  'files-storage-cleanup:prepared-plan',
  'files-storage-cleanup:plan',
  'files-storage-cleanup:confirm',
  'files-ui:set-paused',
  'files-ui:open-folder',
  'files-ui:create-folder',
  'files-ui:update-folder-description',
  'files-ui:cloud-backup-status',
  'files-ui:set-cloud-backup',
  'files-ui:delete-cloud-backup',
  'files-ui:cloud-collections',
  'files-ui:restore-cloud-collection',
  'files-ui:restore-all-cloud-collections',
  'files-ui:set-collection-cloud-sync',
  'files-ui:delete-folder',
  'files-ui:open-file',
  'files-ui:open-default',
  'files-ui:open-with',
  'files-ui:recent-apps',
  'files-ui:reveal-file',
  'files-ui:download-file',
  'files-ui:download-files',
  'files-ui:media-url',
  'files-ui:pick-upload',
  'files-ui:pick-upload-references',
  'files-experiment:pick-native-source',
  'files-experiment:list-native-sources',
  'files-experiment:recover-native-source',
  'files-experiment:revoke-native-source',
  'files-experiment:publish-native-source',
  'files-ui:upload-paths',
  'files-ui:import-path-references',
  'files:preview:open',
  'files:preview:revoke',
  // Epic C: connected sheet page SDK bridge (C7/C8) and public page publish/revoke (C11).
  'sheetdb:page:open',
  'sheetdb:page:request',
  'sheetdb:page:close',
  'files-ui:publish-sheet-page',
  'files-ui:revoke-sheet-page',
];
const LIVE_CHANNELS = ['sulla-files:live-join', 'sulla-files:live-start', 'sulla-files:live-sync', 'sulla-files:live-leave'];

class FakeRegistrar {
  readonly handlers = new Map<string, (...args:any[]) => unknown>();
  handle(channel:string, listener:(...args:any[]) => unknown):void {
    if (this.handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${ channel }'`);
    this.handlers.set(channel, listener);
  }
}

function harness() {
  const ipc = new FakeRegistrar();
  const rawIpc = new FakeRegistrar();
  const mountManager = Object.assign(new EventEmitter(), { status: vi.fn(() => ({ ready: true })) });
  const fileProvider = { start: vi.fn(async() => undefined), stop: vi.fn(async() => undefined), status: vi.fn(), setEnabled: vi.fn() };
  const desktop = {
    ownerWindow: vi.fn(), showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn(),
    startAccessingSecurityScopedResource: vi.fn(), userDataPath: vi.fn(() => '/tmp'), broadcast: vi.fn(), onceWillQuit: vi.fn(),
    showMessageBox: vi.fn(),
  };
  const protocol = { isProtocolHandled: vi.fn(() => false), handle: vi.fn() };
  const registerUseCaseSuggestions = vi.fn();
  const logger = { warn: vi.fn(), error: vi.fn() };
  const deps = {
    ipc, rawIpc, protocol, desktop, logger, registerUseCaseSuggestions,
    client:   { json: vi.fn(), request: vi.fn(), stream: vi.fn(), backupJson: vi.fn(), folderOperationState: vi.fn() },
    services: {
      watcher: vi.fn(() => ({ id: 'watcher' })), rootRegistry: vi.fn(), isProtectedTrackedPath: vi.fn(), linkService: vi.fn(), capture: vi.fn(),
      sourceGateway: vi.fn(), fileProvider: () => fileProvider, mountManager: () => mountManager, backups: vi.fn(), cloudSync: vi.fn(),
      storageCleanup: vi.fn(),
    },
    chatImport: { importChatFiles: vi.fn(), pickAndImportChatFiles: vi.fn() },
    cachePath:  () => '/tmp',
  } as unknown as SullaFilesIpcProviderDependencies;

  return { deps, ipc, rawIpc, mountManager, fileProvider, desktop, protocol, registerUseCaseSuggestions, logger };
}

describe('SullaFilesIpcProvider', () => {
  it('registers exactly the channels the procedural initializer registered, live ones on raw ipcMain', () => {
    // risk: a channel dropped or renamed in the split breaks a Files UI feature with "No handler registered".
    const { deps, ipc, rawIpc } = harness();
    new SullaFilesIpcProvider(deps).register();
    expect([...ipc.handlers.keys()].sort()).toEqual([...PROXIED_CHANNELS].sort());
    expect([...rawIpc.handlers.keys()].sort()).toEqual([...LIVE_CHANNELS].sort());
  });

  it('registers the Files capability protocol and policy in the isolated HTML preview session', () => {
    // risk: relative asset isolation — the dedicated guest session must serve only the same scoped Files capability URLs.
    const { deps, protocol } = harness();
    new SullaFilesIpcProvider(deps).register();

    expect(electronMocks.fromPartition).toHaveBeenCalledWith('sulla-inline-html-preview', { cache: false });
    expect(electronMocks.previewSession.protocol.handle).toHaveBeenCalledWith('sulla-files-preview', expect.any(Function));
    expect(electronMocks.previewSession.webRequest.onBeforeRequest).toHaveBeenCalledWith({ urls: ['<all_urls>'] }, expect.any(Function));
    expect(electronMocks.previewSession.setPermissionRequestHandler).toHaveBeenCalledWith(expect.any(Function));
    expect(protocol.handle).toHaveBeenCalledWith('sulla-files-preview', expect.any(Function));
  });

  it('starts the File Provider, stops it on quit, and wires use-case suggestions to the watcher', () => {
    // risk: lifecycle regression leaves the macOS File Provider running after quit or never started.
    const { deps, fileProvider, desktop, registerUseCaseSuggestions } = harness();
    new SullaFilesIpcProvider(deps).register();
    expect(fileProvider.start).toHaveBeenCalledTimes(1);
    expect(registerUseCaseSuggestions).toHaveBeenCalledTimes(1);
    expect(registerUseCaseSuggestions.mock.calls[0][0]).toEqual({ id: 'watcher' });
    expect(fileProvider.stop).not.toHaveBeenCalled();
    // Quit runs every registered will-quit callback; the File Provider must stop exactly once among them.
    for (const [onQuit] of desktop.onceWillQuit.mock.calls) onQuit();
    expect(fileProvider.stop).toHaveBeenCalledTimes(1);
  });

  it('logs a media protocol failure and still registers every channel', () => {
    // risk: a protocol registration failure must not take down the whole Files IPC surface.
    const { deps, ipc, protocol, logger } = harness();
    const failure = new Error('protocol busy');
    protocol.isProtocolHandled.mockImplementation(() => { throw failure });
    new SullaFilesIpcProvider(deps).register();
    expect(logger.error).toHaveBeenCalledWith('Files media protocol failed to initialize:', failure);
    expect(logger.error).toHaveBeenCalledWith('Connected sheet page SDK protocol failed to initialize:', failure);
    expect(ipc.handlers.size).toBe(PROXIED_CHANNELS.length);
  });

  it('broadcasts native runtime changes to every renderer and serves the current status', async() => {
    // risk: renderers miss mount readiness changes and keep showing a stale native runtime state.
    const { deps, ipc, mountManager, desktop } = harness();
    new SullaFilesIpcProvider(deps).register();
    mountManager.emit('changed', { ready: false });
    expect(desktop.broadcast).toHaveBeenCalledWith('files-ui:native-runtime-changed', { ready: false });
    expect(await ipc.handlers.get('files-ui:native-runtime')!({})).toEqual({ ready: true });
  });

  it('refuses a second registration like Electron did before (no silent double init)', () => {
    // risk: behaviour drift — the split must not add or remove an idempotency guard.
    const { deps } = harness();
    const provider = new SullaFilesIpcProvider(deps);
    provider.register();
    expect(() => provider.register()).toThrow(/second handler/);
  });

  describe('hidden Files surface senders', () => {
    const surfaceSender = () => { const mainFrame = { url: 'app://./agent.html' }; return { hiddenSurface: true, mainFrame }; };
    const humanSender = () => { const mainFrame = { url: 'app://./agent.html' }; return { hiddenSurface: false, mainFrame }; };

    // Story: S1 the hidden surface cannot open native pickers, share, upload or trash through Files IPC
    // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): native save/open dialogs via Files IPC
    // Catches: a surface renderer invoking files-ui:pick-reference / sulla-files:upload and popping a native dialog over the human's window
    it('refuses every non-allowlisted channel before its handler runs', async() => {
      // risk: irreversible side effects + permissions
      const { deps, ipc, desktop } = harness();
      new SullaFilesIpcProvider(deps).register();
      const sender = surfaceSender();
      for (const channel of ['files-ui:pick-reference', 'sulla-files:upload', 'sulla-files:share-file', 'sulla-files:trash', 'files-ui:capture-screenshot']) {
        await expect(async() => ipc.handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, {})).rejects.toThrow(/not available on the hidden Files surface/);
      }
      expect(desktop.showOpenDialog).not.toHaveBeenCalled();
      expect(desktop.showSaveDialog).not.toHaveBeenCalled();
    });

    // Story: S1/S2 the real editor still works inside the surface
    // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
    // Catches: the guard refusing the data channels the document editor needs to load
    it('lets the surface main frame use an allowlisted data channel', async() => {
      const { deps, ipc } = harness();
      new SullaFilesIpcProvider(deps).register();
      const sender = surfaceSender();
      expect(await ipc.handlers.get('files-ui:native-runtime')!({ sender, senderFrame: sender.mainFrame })).toEqual({ ready: true });
    });

    // Story: S1 an iframe inside the surface gets no Files IPC at all
    // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): surface subframe IPC
    // Catches: embedded/preview content in a subframe reaching even allowlisted channels, including live collaboration on raw ipcMain
    it('refuses allowlisted channels, proxied and live, from a surface subframe', async() => {
      // risk: permissions (untrusted embedded content)
      const { deps, ipc, rawIpc } = harness();
      new SullaFilesIpcProvider(deps).register();
      const sender = surfaceSender();
      const subframe = { url: 'sulla-files-preview://tok/index.html' };
      await expect(async() => ipc.handlers.get('files-ui:native-runtime')!({ sender, senderFrame: subframe })).rejects.toThrow(/hidden Files surface/);
      await expect(async() => rawIpc.handlers.get('sulla-files:live-join')!({ sender, senderFrame: subframe }, {})).rejects.toThrow(/hidden Files surface/);
    });

    // Story: S1 nothing changes for the human's own windows
    // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
    // Catches: the surface guard blocking a channel for the human (e.g. capture or pick-reference stops working)
    it('passes human senders through to the handler on any channel', async() => {
      const { deps, ipc } = harness();
      new SullaFilesIpcProvider(deps).register();
      const sender = humanSender();
      expect(await ipc.handlers.get('files-ui:native-runtime')!({ sender, senderFrame: { url: 'app://./sub.html' } })).toEqual({ ready: true });
    });

    // Story: S1 use-case suggestion channels are guarded too
    // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
    // Catches: suggestion channels registered on raw ipcMain, bypassing the surface guard
    it('hands use-case suggestions the guarded registrar, not the raw one', async() => {
      const { deps, ipc, registerUseCaseSuggestions } = harness();
      new SullaFilesIpcProvider(deps).register();
      const registrar = registerUseCaseSuggestions.mock.calls[0][1];
      expect(registrar).not.toBe(ipc);
      const listener = vi.fn(() => 'ok');
      registrar.handle('use-cases:suggest-test', listener);
      const sender = surfaceSender();
      await expect(async() => ipc.handlers.get('use-cases:suggest-test')!({ sender, senderFrame: sender.mainFrame })).rejects.toThrow(/hidden Files surface/);
      expect(listener).not.toHaveBeenCalled();
      const human = humanSender();
      expect(ipc.handlers.get('use-cases:suggest-test')!({ sender: human, senderFrame: human.mainFrame })).toBe('ok');
    });
  });
});
