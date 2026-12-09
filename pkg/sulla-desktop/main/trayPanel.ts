// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Tray Panel — popover BrowserWindow that behaves like a native menu bar dropdown.
 *
 * Architecture mirrors sulla/audio-driver: frameless, transparent window
 * positioned below the tray icon, dismissed on blur.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { BrowserWindow, ipcMain, app, clipboard, dialog, globalShortcut, screen, shell } from 'electron';

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { DataDiskHealthParser, type DataDiskHealthStatus } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import getExtensionManager from '@pkg/main/extensions/manager';
import mainEvents from '@pkg/main/mainEvents';
import { getSullaFilesCaptureService, openScreenshotMarkup, SullaFilesCapturePathClipboardService, type CaptureResult, type ScreenshotMode, type TrayScreenshot } from '@pkg/main/sullaFilesCapture';
import { getSullaFilesLinkService, SharingUnavailableError, type ShareMode } from '@pkg/main/sullaFilesLinkService';
import { getSullaFilesWatcher } from '@pkg/main/sullaFilesWatcher';
import { updateManager } from '@pkg/main/update/UpdateManager';
import Logging from '@pkg/utils/logging';
import { openDocker, openUrlInApp } from '@pkg/window';
import { ensureAgentWindow } from '@pkg/window/agentWindows';
import { openSupportCenter } from '@pkg/window/supportCenter';
import { TrayDockerContainerService } from '@pkg/main/trayPanel/TrayDockerContainerService';
import { TrayMenuController, type TrayMenuAction } from '@pkg/main/trayPanel/TrayMenuController';

const console = Logging.background;

let panelWindow: BrowserWindow | null = null;
let preferencesWindow: BrowserWindow | null = null;
interface CapturePopup {
  window:BrowserWindow;
  url:string;
  capture?:CaptureResult;
  screenshot?:TrayScreenshot;
  running:boolean;
}
let capturePopup:CapturePopup | undefined;
const captureDestinations = new SullaFilesCapturePathClipboardService(() => getSullaFilesWatcher().folder, value => clipboard.writeText(value));
const CAPTURE_SHORTCUTS = ['CommandOrControl+Shift+5', 'CommandOrControl+Shift+U', 'CommandOrControl+Shift+S'];
type DataDiskHealthReader = () => Promise<DataDiskHealthStatus>;

function isTrustedTrayRenderer(event:Electron.IpcMainEvent | Electron.IpcMainInvokeEvent):boolean {
  return [panelWindow, preferencesWindow, capturePopup?.window]
    .some(window => window && !window.isDestroyed() && window.webContents.id === event.sender.id);
}

function requireTrayRenderer(event:Electron.IpcMainEvent | Electron.IpcMainInvokeEvent):void {
  if (!isTrustedTrayRenderer(event)) throw new Error('Files tray actions are only available to Sulla tray windows');
}

async function resolveFilesItem(candidate:string, relative:boolean):Promise<{ absolute: string; relativePath: string; size: number }> {
  if (typeof candidate !== 'string' || !candidate) throw new Error('A Files path is required');
  const root = await fs.promises.realpath(getSullaFilesWatcher().folder);
  const requested = relative ? path.resolve(root, candidate) : path.resolve(candidate);
  if (requested === root || !requested.startsWith(`${ root }${ path.sep }`)) throw new Error('The requested item is outside Sulla Files');
  const absolute = await fs.promises.realpath(requested);
  if (!absolute.startsWith(`${ root }${ path.sep }`)) throw new Error('The requested item resolves outside Sulla Files');
  const info = await fs.promises.stat(absolute);

  return { absolute, relativePath: path.relative(root, absolute).split(path.sep).join('/'), size: info.size };
}

async function trustedCapture(input:CaptureResult):Promise<CaptureResult> {
  if (input.reference?.fileId && /^[a-zA-Z0-9_-]+$/.test(input.reference.fileId) && input.reference.versionId) {
    const kind = ['screenshot', 'recording', 'upload'].includes(input.kind) ? input.kind : 'upload';
    return { ...input, kind, fileId:input.reference.fileId, path:input.reference.path, relativePath:input.reference.path, name:path.basename(input.reference.path), size:input.reference.size };
  }
  const item = await resolveFilesItem(input.relativePath, true);
  const indexed = await getSullaFilesWatcher().findFile(item.relativePath);
  const kind = ['screenshot', 'recording', 'upload'].includes(input.kind) ? input.kind : 'upload';

  return { path: item.absolute, relativePath: item.relativePath, name: path.basename(item.absolute), size: item.size, kind, fileId: indexed?.id };
}

const preferenceDefaults = {
  defaultAction:             'share',
  keepCapturesAvailable:     true,
  expiryDays:                30,
  visitorMode:               'view',
  screenshotLocation:        'Screenshots',
  recordingLocation:         'Recordings',
  ordinaryKeepAvailable:     false,
  recordMic:                 true,
  recordCamera:              false,
} as const;

const preferenceKeys:Record<keyof typeof preferenceDefaults, { property:string; cast:'string'|'number'|'boolean' }> = {
  defaultAction:         { property: 'sullaFilesCaptureDefaultAction', cast: 'string' },
  keepCapturesAvailable: { property: 'sullaFilesKeepCapturesAvailable', cast: 'boolean' },
  expiryDays:            { property: 'sullaFilesCaptureExpiryDays', cast: 'number' },
  visitorMode:           { property: 'sullaFilesCaptureVisitorMode', cast: 'string' },
  screenshotLocation:    { property: 'sullaFilesScreenshotLocation', cast: 'string' },
  recordingLocation:     { property: 'sullaFilesRecordingLocation', cast: 'string' },
  ordinaryKeepAvailable: { property: 'sullaFilesOrdinaryKeepAvailable', cast: 'boolean' },
  recordMic:             { property: 'sullaFilesRecordMic', cast: 'boolean' },
  recordCamera:          { property: 'sullaFilesRecordCamera', cast: 'boolean' },
};

async function capturePreferences():Promise<Record<string, unknown>> {
  const entries = await Promise.all(Object.entries(preferenceKeys).map(async([key, value]) => [key, await SullaSettingsModel.get(value.property, preferenceDefaults[key as keyof typeof preferenceDefaults])]));

  return Object.fromEntries(entries);
}

function openFilesScreen(section?:string, filePath?:string):void {
  const agentWindow = ensureAgentWindow();
  if (!agentWindow) return;
  const send = () => agentWindow.webContents.send('agent-command', { command: 'open-tab', mode: 'files', section, path: filePath });

  if (agentWindow.webContents.isLoading()) agentWindow.webContents.once('did-finish-load', send);
  else send();
  panelWindow?.hide();
}

function showCaptureResult(capture?:CaptureResult, screenshot?:TrayScreenshot):void {
  if (capturePopup && !capturePopup.window.isDestroyed()) capturePopup.window.destroy();
  // 360px card from the mockup plus a 12px margin for its shadow, top-right like a capture toast.
  const workArea = screen.getPrimaryDisplay().workArea;
  const window = new BrowserWindow({
    width: 384, height: 307, x: workArea.x + workArea.width - 384 - 8, y: workArea.y + 8,
    show: false, frame: false, transparent: true, hasShadow: false, resizable: false, alwaysOnTop: true, skipTaskbar: true,
    title: 'Sulla Files — Capture',
    webPreferences: { contextIsolation: false, nodeIntegration: true },
  });
  const panelFile = path.join(app.getAppPath(), 'dist', 'app', 'trayPanel', 'afterCapture.html');
  const popup = { window, capture, screenshot, url: pathToFileURL(panelFile).href, running: false };
  capturePopup = popup;
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('closed', () => {
    if (capturePopup === popup) capturePopup = undefined;
  });
  window.once('ready-to-show', () => {
    if (capturePopup !== popup) return;
    window.show();
    const display = capture ?? (screenshot && { name: screenshot.name, size: screenshot.bytes.length, kind: 'screenshot' });
    window.webContents.send('files-after-capture:show', display);
  });
  void window.loadFile(panelFile).catch(error => {
    if (!window.isDestroyed()) window.destroy();
    console.warn('[SullaFiles] capture popup failed:', error);
  });
}

function ownsCapturePopup(event:Electron.IpcMainInvokeEvent | Electron.IpcMainEvent, popup:CapturePopup):boolean {
  return capturePopup === popup && !popup.window.isDestroyed() &&
    event.sender === popup.window.webContents && event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.url === popup.url;
}

async function withCapturePopup<T>(event:Electron.IpcMainInvokeEvent, action:(popup:CapturePopup, isCurrent:() => boolean) => Promise<T>):Promise<T> {
  const popup = capturePopup;
  if (!popup || !ownsCapturePopup(event, popup)) throw new Error('This window does not own the capture');
  if (popup.running) throw new Error('Another capture action is already running');
  popup.running = true;
  try { return await action(popup, () => ownsCapturePopup(event, popup)) } finally { popup.running = false }
}

function openFilesPreferences(tab = 'capture'):void {
  if (preferencesWindow && !preferencesWindow.isDestroyed()) {
    preferencesWindow.show();
    preferencesWindow.webContents.send('files-preferences:select-tab', tab);
    return;
  }
  // 410px wide like the mockup; on macOS the drawn 38px title bar hosts the real traffic lights.
  const mac = process.platform === 'darwin';
  preferencesWindow = new BrowserWindow({
    width: 410, height: mac ? 574 : 536, resizable: false, maximizable: false, fullscreenable: false, show: false,
    title: 'Sulla Files — Preferences', backgroundColor: '#fafbfc',
    ...(mac ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 14, y: 13 } } : {}),
    webPreferences: { contextIsolation: false, nodeIntegration: true },
  });
  preferencesWindow.loadFile(path.join(app.getAppPath(), 'dist', 'app', 'trayPanel', 'preferences.html'), { query: { tab } });
  preferencesWindow.once('ready-to-show', () => preferencesWindow?.show());
  preferencesWindow.on('closed', () => { preferencesWindow = null });
  panelWindow?.hide();
}

function registerCaptureShortcuts():void {
  const registrations:Array<[string, () => void]> = [
    [CAPTURE_SHORTCUTS[0], () => getSullaFilesCaptureService().trayScreenshot('area', captureDestinations).then(screenshot => showCaptureResult(screenshot.capture, screenshot)).catch(error => { if (!(error as any)?.cancelled) console.warn('[SullaFiles] shortcut screenshot failed:', error) })],
    [CAPTURE_SHORTCUTS[1], () => {
      if (!panelWindow || panelWindow.isDestroyed()) createTrayPanel();
      panelWindow?.show();
      const send = () => { panelWindow?.webContents.send('tray-panel:select-view', 'files'); panelWindow?.webContents.send('tray-panel:shortcut-upload') };

      if (panelWindow?.webContents.isLoading()) panelWindow.webContents.once('did-finish-load', send);
      else send();
    }],
    [CAPTURE_SHORTCUTS[2], () => ensureAgentWindow()],
  ];

  for (const [accelerator, handler] of registrations) {
    if (!globalShortcut.isRegistered(accelerator) && !globalShortcut.register(accelerator, handler)) console.warn(`[SullaFiles] global shortcut ${ accelerator } is owned by macOS or another app`);
  }
}

/**
 * Fit the panel to the active view. Existing views keep the original 400x480;
 * the Files view sizes to its content. The panel stays centred under the tray.
 */
function resizePanelForView(view:string, size?:{ width:number; height:number }):void {
  if (!panelWindow || panelWindow.isDestroyed()) return;
  const bounds = panelWindow.getBounds();
  const workArea = screen.getDisplayMatching(bounds).workArea;
  const width = view === 'files' && size ? Math.round(size.width) : 400;
  const height = view === 'files' && size ? Math.min(Math.round(size.height), workArea.y + workArea.height - bounds.y) : 480;

  panelWindow.setBounds({ x: Math.round(bounds.x + (bounds.width - width) / 2), y: bounds.y, width, height }, false);
}

export function createTrayPanel(
  readDataDiskHealth:DataDiskHealthReader = async() => DataDiskHealthParser.unknown(),
  readDockerState:() => string = () => 'STOPPED',
): BrowserWindow {
  if (panelWindow && !panelWindow.isDestroyed()) {
    return panelWindow;
  }

  panelWindow = new BrowserWindow({
    width:           400,
    height:          480,
    show:            false,
    frame:           false,
    transparent:     true,
    resizable:       false,
    skipTaskbar:     true,
    alwaysOnTop:     true,
    hasShadow:       false,
    webPreferences: {
      contextIsolation:     false,
      nodeIntegration:      true,
      backgroundThrottling: false,
    },
  });

  // Load panel via filesystem path (not app:// protocol) so that
  // require() in panel.js can resolve relative paths to renderer modules.
  // This matches how the standalone audio-driver loads its renderer.
  const appRoot = app.getAppPath();
  const trayPanelDir = path.join(appRoot, 'dist', 'app', 'trayPanel');
  panelWindow.loadFile(path.join(trayPanelDir, 'index.html'));

  // Open DevTools with Cmd+Shift+I (debug the tray panel renderer)
  panelWindow.webContents.on('before-input-event', (_event, input) => {
    if (input.meta && input.shift && input.key === 'i') {
      panelWindow?.webContents.openDevTools({ mode: 'detach' });
    }
  });

  // The renderer cannot see its own visibility (background throttling is
  // off, so document.hidden stays false). Tell it, so it polls and animates
  // only while the panel is on screen.
  const sendVisibility = (shown:boolean) => {
    if (panelWindow && !panelWindow.isDestroyed()) panelWindow.webContents.send('tray-panel:visibility', shown);
  };
  panelWindow.on('show', () => sendVisibility(true));
  panelWindow.on('hide', () => sendVisibility(false));

  // Hide on blur — click anywhere else to dismiss
  panelWindow.on('blur', () => {
    panelWindow?.hide();
  });

  // Don't destroy, just hide
  panelWindow.on('close', (e) => {
    e.preventDefault();
    panelWindow?.hide();
  });

  // ── IPC handlers (panel → main) ───────────────────────────────────────
  registerPanelIpc(readDataDiskHealth, readDockerState);
  registerCaptureShortcuts();
  return panelWindow;
}

/**
 * Toggle panel visibility, positioning it below the tray icon bounds.
 */
export function toggleTrayPanel(
  trayBounds:Electron.Rectangle,
  readDataDiskHealth?:DataDiskHealthReader,
  readDockerState:() => string = () => 'STOPPED',
): void {
  if (!panelWindow || panelWindow.isDestroyed()) {
    createTrayPanel(readDataDiskHealth, readDockerState);
  }

  if (panelWindow!.isVisible()) {
    panelWindow!.hide();
    return;
  }

  // Position below the tray icon, centered horizontally
  const { x, y, width } = trayBounds;
  const panelBounds = panelWindow!.getBounds();
  const px = Math.round(x + width / 2 - panelBounds.width / 2);
  const py = y + 4;

  panelWindow!.setPosition(px, py, false);
  panelWindow!.show();
}

/**
 * Send a state update to the panel renderer.
 */
export function sendPanelState(state: {
  docker?: string;
}): void {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('tray-panel:state-update', state);
  }
}

/**
 * Send audio capture state to the panel renderer.
 */
export function sendAudioState(state: { running: boolean; message?: string }): void {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('tray-panel:audio-state', state);
  }
}

/**
 * Send audio level data to the panel renderer for meter display.
 */
export function sendAudioMicLevel(level: number): void {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('tray-panel:audio-mic-level', level);
  }
}

export function sendAudioSpeakerLevel(level: number): void {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('tray-panel:audio-speaker-level', level);
  }
}

/**
 * Send available audio devices to the panel renderer.
 */
export function sendAudioDevices(data: {
  inputs:        { deviceId: string; label: string }[];
  outputs:       { deviceId: string; label: string }[];
  activeInput?:  string;
  activeOutput?: string;
}): void {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('tray-panel:audio-devices', data);
  }
}

/**
 * Send audio detection state (VAD, noise, feedback) to the panel renderer.
 */
export function sendAudioDetection(data: {
  statusDotClass: string;
  statusText:     string;
  noisePct:       number;
  noiseLevel:     string;
  noiseLabel:     string;
  feedbackPct:    number;
  feedbackLabel:  string;
}): void {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('tray-panel:audio-detection', data);
  }
}

/**
 * Send settings state (autoStart, startInBackground) to the panel renderer.
 */
export function sendSettingsState(state: { autoStart: boolean; startInBackground: boolean }): void {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('tray-panel:settings-state', state);
  }
}

/**
 * Destroy the panel window (app quit).
 */
export function destroyTrayPanel(): void {
  for (const accelerator of CAPTURE_SHORTCUTS) globalShortcut.unregister(accelerator);
  if (preferencesWindow && !preferencesWindow.isDestroyed()) preferencesWindow.destroy();
  if (capturePopup && !capturePopup.window.isDestroyed()) capturePopup.window.destroy();
  preferencesWindow = null;
  capturePopup = undefined;
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.removeAllListeners('close');
    panelWindow.destroy();
  }
  panelWindow = null;
}

// ── IPC registration (idempotent) ─────────────────────────────────────────

let ipcRegistered = false;

function registerPanelIpc(readDataDiskHealth:DataDiskHealthReader, readDockerState:() => string): void {
  if (ipcRegistered) return;
  ipcRegistered = true;

  const dockerContainers = new TrayDockerContainerService(
    async() => (await getExtensionManager())?.client,
    readDockerState,
  );
  const sendAgentCommand = (command:Record<string, unknown>):Promise<void> => new Promise((resolve, reject) => {
    const agentWindow = ensureAgentWindow();
    if (!agentWindow || agentWindow.isDestroyed() || agentWindow.webContents.isDestroyed()) {
      reject(new Error('Sulla window is unavailable'));
      return;
    }
    const send = () => {
      if (agentWindow.isDestroyed() || agentWindow.webContents.isDestroyed()) {
        reject(new Error('Sulla window closed before opening the tray section'));
        return;
      }
      agentWindow.webContents.send('agent-command', command);
      resolve();
    };
    if (agentWindow.webContents.isLoading()) agentWindow.webContents.once('did-finish-load', send);
    else send();
  });
  const menuController = new TrayMenuController({
    showMainWindow: () => { ensureAgentWindow(); },
    sendAgentCommand,
    openCaptureStudio: async() => {
      const { openCaptureStudio } = await import('@pkg/window');
      openCaptureStudio();
    },
    closePanel: () => panelWindow?.hide(),
  });

  ipcMain.on('tray-panel:open-main', () => {
    ensureAgentWindow();
    panelWindow?.hide();
  });

  ipcMain.on('tray-panel:open-docker', () => {
    openDocker();
    panelWindow?.hide();
  });

  ipcMain.handle('tray-panel:menu-action', async(event, action:unknown) => {
    requireTrayRenderer(event);
    if (!action || typeof action !== 'object') return false;
    const value = action as Record<string, unknown>;
    const validTypes = ['open-sulla', 'secretary', 'capture-studio', 'bookmarks'];
    const validModes = ['decide', 'chat', 'browser', 'conversations', 'routines', 'marketplace', 'files', 'vault', 'history', 'docker', 'preferences', 'capture-studio'];
    let normalized:TrayMenuAction | undefined;
    if (validTypes.includes(String(value.type))) {
      normalized = { type: value.type as 'open-sulla' | 'secretary' | 'capture-studio' | 'bookmarks' };
    } else if (value.type === 'section' && validModes.includes(String(value.mode))) {
      const section = typeof value.section === 'string' && value.section.length < 100 ? value.section : undefined;
      const studioSection = typeof value.studioSection === 'string' && value.studioSection.length < 100 ? value.studioSection : undefined;
      normalized = { type: 'section', mode: String(value.mode), section, studioSection };
    }
    return normalized ? menuController.open(normalized) : false;
  });
  ipcMain.handle('tray-panel:docker-containers', (event) => {
    requireTrayRenderer(event);
    return dockerContainers.list();
  });
  ipcMain.on('tray-panel:docker-cancel', (event) => {
    if (isTrustedTrayRenderer(event)) dockerContainers.cancel();
  });

  ipcMain.on('tray-panel:secretary-mode', () => {
    const agentWindow = ensureAgentWindow();

    if (agentWindow) {
      const sendCommand = () => agentWindow.webContents.send('agent-command', { command: 'new-secretary-tab' });

      if (agentWindow.webContents.isLoading()) {
        agentWindow.webContents.once('did-finish-load', sendCommand);
      } else {
        sendCommand();
      }
    }
    panelWindow?.hide();
  });

  ipcMain.on('tray-panel:open-capture-studio', async() => {
    panelWindow?.hide();
    const { openCaptureStudio } = await import('@pkg/window');

    openCaptureStudio();
  });

  ipcMain.handle('tray-panel:files-status', (event) => { requireTrayRenderer(event); return getSullaFilesWatcher().status() });
  ipcMain.handle('tray-panel:data-disk-health', async(event) => {
    requireTrayRenderer(event);
    try { return await readDataDiskHealth() } catch { return DataDiskHealthParser.unknown() }
  });
  ipcMain.handle('tray-panel:files-pause', (event, paused:boolean) => { requireTrayRenderer(event); return getSullaFilesWatcher().setPaused(paused === true) });
  ipcMain.handle('tray-panel:files-pause-hour', (event) => { requireTrayRenderer(event); return getSullaFilesWatcher().pauseFor(60 * 60_000) });
  ipcMain.on('tray-panel:view-change', (_event, view:string, size?:{ width:number; height:number }) => resizePanelForView(view, size));
  ipcMain.handle('tray-panel:files-open', async(event) => {
    requireTrayRenderer(event);
    await getSullaFilesWatcher().openFolder();
    panelWindow?.hide();
  });

  ipcMain.handle('tray-panel:files-dashboard', async(event) => {
    requireTrayRenderer(event);
    // Each part loads independently with a deadline so one slow or failing
    // source can't leave the whole panel stuck on "Loading…".
    const within = <T>(promise:Promise<T>, ms = 8_000):Promise<T> => Promise.race([promise, new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error('timed out')), ms))]);
    const [statusResult, filesResult, preferencesResult, sharesResult] = await Promise.allSettled([
      within(getSullaFilesWatcher().status()),
      within(getSullaFilesWatcher().recentFiles(4)),
      within(capturePreferences()),
      within(getSullaFilesLinkService().list()),
    ]);
    const status = statusResult.status === 'fulfilled' ? statusResult.value : { state: 'error', pendingFiles: 0, lastError: 'Could not check sync', serverConfigured: false, location: 'local' };
    const files = filesResult.status === 'fulfilled' ? filesResult.value : [];
    const preferences = preferencesResult.status === 'fulfilled' ? preferencesResult.value : {};
    const shares = sharesResult.status === 'fulfilled' ? sharesResult.value : [];
    const sharingUnavailable = sharesResult.status === 'rejected' && sharesResult.reason instanceof SharingUnavailableError;
    const filesError = filesResult.status === 'rejected';
    const sharesError = sharesResult.status === 'rejected' && !sharingUnavailable;

    return { status, files, preferences, shares, recording: getSullaFilesCaptureService().recordingState(), sharingUnavailable, filesError, sharesError };
  });

  ipcMain.handle('tray-panel:capture-screenshot', async(event, mode:ScreenshotMode) => {
    requireTrayRenderer(event);
    if (!['area', 'window', 'full'].includes(mode)) throw new Error('Unknown screenshot mode');
    panelWindow?.hide();
    try {
      const screenshot = await getSullaFilesCaptureService().trayScreenshot(mode, captureDestinations);

      showCaptureResult(screenshot.capture, screenshot);
    } catch (error) {
      panelWindow?.show();
      throw error;
    }
  });
  ipcMain.handle('tray-panel:capture-record', async(event, input:{ mic:boolean; camera:boolean }) => {
    requireTrayRenderer(event);
    panelWindow?.hide();
    const result = await getSullaFilesCaptureService().toggleRecording(input, { setup: true });

    if (result.capture) showCaptureResult(result.capture);
    else if (!result.recording && !result.setup) panelWindow?.show();

    return result;
  });
  ipcMain.handle('tray-panel:capture-upload', async(event) => {
    requireTrayRenderer(event);
    panelWindow?.hide();
    try { return await getSullaFilesCaptureService().upload() } finally { panelWindow?.show() }
  });
  ipcMain.handle('tray-panel:share-capture', async(event, capture:CaptureResult, options:{ mode:ShareMode }) => {
    requireTrayRenderer(event);
    if (!options || !['view', 'download'].includes(options.mode)) throw new Error('Unknown share mode');
    return getSullaFilesCaptureService().share(await trustedCapture(capture), { mode: options.mode });
  });
  ipcMain.handle('tray-panel:share-popup-capture', (event, options:{ mode:ShareMode }) => withCapturePopup(event, async(popup, isCurrent) => {
    if (!options || !['view', 'download'].includes(options.mode)) throw new Error('Unknown share mode');
    const service = getSullaFilesCaptureService();
    const capture = popup.capture ?? (popup.screenshot && await service.importTrayScreenshot(popup.screenshot));
    if (!capture || !isCurrent()) throw new Error('The capture is no longer available');
    return service.share(capture, { mode: options.mode });
  }));
  ipcMain.handle('tray-panel:copy-capture-path', event => withCapturePopup(event, async(popup, isCurrent) => {
    if (!popup.screenshot) {
      if (!popup.capture) throw new Error('The capture is no longer available');
      return captureDestinations.copy(popup.capture.relativePath, isCurrent);
    }
    const screenshot = popup.screenshot;
    return captureDestinations.saveScreenshot(screenshot, async name => {
      const selected = await dialog.showSaveDialog(popup.window, {
        title: 'Save screenshot', defaultPath: name, filters: [{ name: 'PNG image', extensions: ['png'] }],
      });
      return selected.canceled ? undefined : selected.filePath;
    }, isCurrent, () => getSullaFilesCaptureService().importTrayScreenshot(screenshot));
  }));
  ipcMain.on('files-after-capture:close', event => {
    if (capturePopup && ownsCapturePopup(event, capturePopup)) capturePopup.window.close();
  });
  ipcMain.on('files-after-capture:resize', (event, height:number) => {
    if (capturePopup && ownsCapturePopup(event, capturePopup) && height > 0) capturePopup.window.setContentSize(384, Math.min(Math.round(height), 600));
  });
  ipcMain.handle('tray-panel:copy-share', (event, url:string) => {
    requireTrayRenderer(event);
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Only web share links can be copied');
    clipboard.writeText(parsed.toString());
  });
  ipcMain.on('tray-panel:set-capture-toggle', (event, id:string, value:boolean) => {
    if (!isTrustedTrayRenderer(event)) return;
    const property = id === 'record-cam' ? preferenceKeys.recordCamera : preferenceKeys.recordMic;

    SullaSettingsModel.set(property.property, value, property.cast).catch(error => console.warn('[SullaFiles] capture preference failed:', error));
  });
  ipcMain.on('tray-panel:files-preferences', (event, tab?:string) => { if (!isTrustedTrayRenderer(event)) return; openFilesPreferences(tab) });
  ipcMain.on('tray-panel:open-files-screen', (event, section?:string) => { if (!isTrustedTrayRenderer(event)) return; openFilesScreen(section) });
  ipcMain.handle('tray-panel:resolve-file', async(event, relativePath:string) => {
    requireTrayRenderer(event);
    const item = await resolveFilesItem(relativePath, true);
    openFilesScreen(undefined, relativePath);
    shell.showItemInFolder(item.absolute);
  });
  ipcMain.handle('tray-panel:open-file', async(event, relativePath:string) => {
    requireTrayRenderer(event);
    const item = await resolveFilesItem(relativePath, true);
    const error = await shell.openPath(item.absolute);
    if (error) throw new Error(error);
    panelWindow?.hide();
  });
  ipcMain.handle('tray-panel:markup', async(event, filePath:string) => {
    requireTrayRenderer(event);
    const item = await resolveFilesItem(filePath, false);
    if (!item.absolute.toLowerCase().endsWith('.png')) throw new Error('Only PNG captures can be marked up');
    openScreenshotMarkup(item.absolute);
  });

  ipcMain.handle('tray-panel:files-preferences-get', (event) => { requireTrayRenderer(event); return capturePreferences() });
  ipcMain.handle('tray-panel:files-preferences-set', async(event, key:keyof typeof preferenceKeys, value:unknown) => {
    requireTrayRenderer(event);
    const setting = preferenceKeys[key];

    if (!setting) throw new Error(`Unknown Sulla Files preference: ${ key }`);
    await SullaSettingsModel.set(setting.property, value, setting.cast);

    return capturePreferences();
  });

  ipcMain.on('tray-panel:open-support', (event: Electron.IpcMainEvent) => {
    if (!isTrustedTrayRenderer(event)) return;
    openSupportCenter('home'); panelWindow?.hide();
  });

  ipcMain.on('tray-panel:open-url', (event: Electron.IpcMainEvent, url: string) => {
    if (!isTrustedTrayRenderer(event)) return;
    let parsed:URL;
    try { parsed = new URL(url) } catch { return }
    if (!['https:', 'http:'].includes(parsed.protocol)) return;
    openUrlInApp(parsed.toString());
    panelWindow?.hide();
  });

  ipcMain.handle('tray-panel:check-updates', async() => {
    panelWindow?.hide();
    await updateManager.checkForUpdates('manual');
  });

  ipcMain.on('tray-panel:quit', async() => {
    // 1. Hide the tray panel immediately for visual feedback
    panelWindow?.hide();

    // 2. Tell all renderer windows to stop capture / recording
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('app:before-quit');
      }
    }

    // 3. Stop audio capture from the main process side
    try {
      const audioDriver = await import('@pkg/main/audio-driver/init');

      await audioDriver.shutdown();
    } catch (err) {
      console.error('[TrayPanel] Pre-quit audio shutdown error:', err);
    }

    // 4. Close all open windows (gives them a chance to run onBeforeUnmount)
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.close();
      }
    }

    // 5. Trigger the full shutdown sequence
    app.quit();
  });

  // ── Settings toggle IPC handlers ──────────────────────────────────────

  ipcMain.handle('tray-panel:get-settings', async() => {
    try {
      const cfg = await mainEvents.invoke('settings-fetch');

      return {
        autoStart:         cfg.application.autoStart,
        startInBackground: cfg.application.startInBackground,
      };
    } catch {
      return { autoStart: false, startInBackground: false };
    }
  });

  ipcMain.on('tray-panel:set-setting', (_event: Electron.IpcMainEvent, data: { key: string; value: boolean }) => {
    if (data.key === 'autoStart') {
      mainEvents.emit('settings-write', { application: { autoStart: data.value } });
    } else if (data.key === 'startInBackground') {
      mainEvents.emit('settings-write', { application: { startInBackground: data.value } });
    }
  });

  // ── Audio panel IPC handlers ──────────────────────────────────────────
  // These are handled by audio-driver/init.js which registers its own
  // ipcMain.on('tray-panel:audio-*') handlers. The audio-driver init
  // module is loaded in background.ts and registers all handlers there.
  // No duplicate registration needed here.
}
