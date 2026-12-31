// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Specs for the Electron desktop adapter behind Files IPC: the hidden agent Files surface can never open
// native dialogs or Finder/app launches on the human's Mac (QA path epic round 2, #5049).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  dialog:  { showOpenDialog: vi.fn(async() => ({ canceled: true, filePaths: [] })), showSaveDialog: vi.fn(async() => ({ canceled: true })), showMessageBox: vi.fn(async() => ({ response: 0 })) },
  shell:   { openPath: vi.fn(async() => ''), showItemInFolder: vi.fn() },
}));
vi.mock('electron', () => ({ ...electron, ipcMain: { handle: vi.fn() }, app: { getPath: vi.fn(), once: vi.fn() }, BrowserWindow: {}, protocol: {}, webContents: { getAllWebContents: () => [] } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({
  agentWindowFromSender: vi.fn(() => null),
  isAgentFilesSurfaceSender: (sender: any) => sender?.hiddenSurface === true,
}));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } } }));
vi.mock('@pkg/utils/paths', () => ({ default: { cache: '/tmp' } }));
vi.mock('@pkg/main/SullaFilesIpcProvider', () => ({}));
vi.mock('@pkg/main/cloud/filesSyncV1', () => ({}));
vi.mock('@pkg/main/filesApp', () => ({}));
vi.mock('@pkg/main/filesApp/FilesAppBridgeService', () => ({}));
vi.mock('@pkg/main/filesApp/FilesAppIpcHandlers', () => ({}));
vi.mock('@pkg/main/ipcMain', () => ({}));
vi.mock('@pkg/main/storageCleanup/StorageCleanupService', () => ({}));
vi.mock('@pkg/main/sullaFileProvider', () => ({}));
vi.mock('@pkg/main/sullaFilesBackups', () => ({}));
vi.mock('@pkg/main/sullaFilesCapture', () => ({}));
vi.mock('@pkg/main/sullaFilesChatImport', () => ({}));
vi.mock('@pkg/main/sullaFilesClient', () => ({}));
vi.mock('@pkg/main/sullaFilesLinkService', () => ({}));
vi.mock('@pkg/main/sullaFilesMountManager', () => ({}));
vi.mock('@pkg/main/sullaFilesRootRegistry', () => ({}));
vi.mock('@pkg/main/sullaFilesSourceGateway', () => ({}));
vi.mock('@pkg/main/sullaFilesWatcher', () => ({}));
vi.mock('@pkg/main/useCaseSuggestionIpc', () => ({}));

import { SullaFilesIpcElectronDesktop } from '@pkg/main/sullaFilesIpc';

const surface = { hiddenSurface: true } as any;
const human = { hiddenSurface: false } as any;

beforeEach(() => {
  for (const group of Object.values(electron)) for (const spy of Object.values(group)) spy.mockClear();
});

describe('SullaFilesIpcElectronDesktop', () => {
  // Story: S1 the hidden surface never pops a native dialog, opens an app, or reveals Finder on the human's screen
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): native save/open dialogs via Files IPC
  // Catches: an allowlisted handler that still reaches dialog/shell when invoked from the hidden surface
  it('refuses every native desktop action for a hidden surface sender without calling Electron', async() => {
    // risk: irreversible side effects (files written, apps launched) on the human's Mac
    const desktop = new SullaFilesIpcElectronDesktop();
    expect(() => desktop.showOpenDialog(undefined, {}, surface)).toThrow(/hidden Files surface/);
    expect(() => desktop.showSaveDialog(undefined, {}, surface)).toThrow(/hidden Files surface/);
    expect(() => desktop.showMessageBox(undefined, { message: 'x' }, surface)).toThrow(/hidden Files surface/);
    expect(() => desktop.openPath('/tmp/a.txt', surface)).toThrow(/hidden Files surface/);
    expect(() => desktop.showItemInFolder('/tmp/a.txt', surface)).toThrow(/hidden Files surface/);
    expect(electron.dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(electron.dialog.showSaveDialog).not.toHaveBeenCalled();
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
    expect(electron.shell.openPath).not.toHaveBeenCalled();
    expect(electron.shell.showItemInFolder).not.toHaveBeenCalled();
  });

  // Story: S1 nothing changes for the human: their own dialogs and Finder reveals still work
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
  // Catches: the refusal applied to the human's own windows or to callers that pass no sender
  it('still opens dialogs and shell actions for human senders and sender-less callers', async() => {
    const desktop = new SullaFilesIpcElectronDesktop();
    await desktop.showOpenDialog(undefined, { title: 't' }, human);
    await desktop.showSaveDialog(undefined, { defaultPath: 'a.txt' });
    await desktop.openPath('/tmp/a.txt', human);
    desktop.showItemInFolder('/tmp/a.txt');
    expect(electron.dialog.showOpenDialog).toHaveBeenCalledWith({ title: 't' });
    expect(electron.dialog.showSaveDialog).toHaveBeenCalledWith({ defaultPath: 'a.txt' });
    expect(electron.shell.openPath).toHaveBeenCalledWith('/tmp/a.txt');
    expect(electron.shell.showItemInFolder).toHaveBeenCalledWith('/tmp/a.txt');
  });
});
