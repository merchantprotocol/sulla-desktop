// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Capture Studio RPC bus — lets main-process code (agent tools) reach
 * into the CaptureStudio renderer window and invoke composable methods
 * (useRecorder, useMediaSources, useAudioDriver) that only exist there.
 *
 * Shape:
 *   1. CaptureStudio.vue mounts → sends `capture-studio:rpc-register`.
 *      Main records the WebContents id as the active bridge target.
 *   2. Main code calls `callCaptureStudio(command, params, timeoutMs)`.
 *      The bus auto-opens CaptureStudio if no renderer is registered,
 *      waits for the register ping (up to `openWaitMs`), assigns a
 *      unique rpcId, and sends `capture-studio:rpc` with { rpcId,
 *      command, params } to the renderer.
 *   3. Renderer resolves the command and sends
 *      `capture-studio:rpc-reply` { rpcId, ok, result?, error? } back.
 *      The bus matches the reply to the pending promise by rpcId.
 *   4. If the renderer never replies within `timeoutMs`, the promise
 *      rejects with a timeout error.
 *
 * Keeping this dumb on purpose: one active bridge at a time (the most
 * recently mounted CaptureStudio), serialized per rpcId. No retries,
 * no queueing. Agent tools can retry themselves.
 */

import { BrowserWindow, WebContents, desktopCapturer, ipcMain, screen } from 'electron';

import { CredentialCaptureGate } from './browserTabs/CredentialCaptureGate';
import { CredentialFilledBrowserSurfaces } from './browserTabs/CredentialFilledBrowserSurfaces';

import { openCaptureStudio } from '@pkg/window';
import Logging from '@pkg/utils/logging';

const console = Logging.background;

const RPC_REQUEST  = 'capture-studio:rpc';
const RPC_REPLY    = 'capture-studio:rpc-reply';
const RPC_REGISTER = 'capture-studio:rpc-register';
const RPC_UNREGISTER = 'capture-studio:rpc-unregister';
const RECORDING_STATE = 'capture-studio:recording-state';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject:  (reason: Error) => void;
  timer:   ReturnType<typeof setTimeout>;
  sender: WebContents;
  releaseStart?: () => void;
}

interface RpcReply {
  rpcId:   string;
  ok:      boolean;
  result?: unknown;
  error?:  string;
}

interface CallOptions {
  /** How long to wait for the renderer's reply before rejecting. */
  timeoutMs?: number;
  /** How long to wait for a CaptureStudio to register after we auto-open it. */
  openWaitMs?: number;
}

let activeContents: WebContents | null = null;
const captureGate = CredentialCaptureGate.processWide();
const browserSurfaces = new CredentialFilledBrowserSurfaces();
const pending = new Map<string, PendingRpc>();
const registerWaiters: Array<() => void> = [];

export function getCaptureStudioContents(): WebContents | null {
  return activeContents && !activeContents.isDestroyed() ? activeContents : null;
}

export function isCaptureStudioReady(): boolean {
  return !!activeContents && !activeContents.isDestroyed();
}

export function getCaptureStudioRecordingState(): boolean {
  const contents = getCaptureStudioContents();
  return !!contents && captureGate.isRecording(contents);
}

function broadcastRecordingState(value: boolean): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(RECORDING_STATE, { recording: value });
  }
}

/**
 * Call a CaptureStudio renderer command. Resolves with the renderer's
 * result or rejects with an Error. Auto-opens CaptureStudio if it isn't
 * currently registered; the caller blocks until the new renderer's
 * listener comes up (or openWaitMs elapses).
 */
export async function callCaptureStudio<T = unknown>(
  command: string,
  params: Record<string, unknown> = {},
  opts: CallOptions = {},
): Promise<T> {
  const { timeoutMs = 10_000, openWaitMs = 6_000 } = opts;

  if (!isCaptureStudioReady()) {
    // Bring up the window if it's missing. openCaptureStudio() creates
    // or focuses. Either way, the renderer will dispatch RPC_REGISTER
    // once it mounts.
    openCaptureStudio();
    await waitForRegister(openWaitMs);
  }

  const contents = activeContents;
  if (!contents || contents.isDestroyed()) {
    throw new Error('CaptureStudio renderer did not come up.');
  }

  const rpcId = `rpc_${ Date.now() }_${ Math.random().toString(36).slice(2, 8) }`;

  // Renderer startup/acquisition is asynchronous. Block fills from dispatch
  // until the renderer reports a result (even if the agent's wait times out).
  const releaseStart = command === 'recorder.start' ? captureGate.beginRecordingStart(browserSurfaces) : undefined;
  if (releaseStart === null) {
    return { started: false, reason: CredentialCaptureGate.blockedCapture } as T;
  }

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!releaseStart) pending.delete(rpcId);
      reject(new Error(`CaptureStudio RPC "${ command }" timed out after ${ timeoutMs }ms.`));
    }, timeoutMs);

    pending.set(rpcId, {
      resolve: (v) => resolve(v as T),
      reject,
      timer,
      sender: contents,
      releaseStart,
    });

    try {
      contents.send(RPC_REQUEST, { rpcId, command, params });
    } catch (error) {
      pending.delete(rpcId);
      clearTimeout(timer);
      releaseStart?.();
      reject(error);
    }
  });
}

function waitForRegister(timeoutMs: number): Promise<void> {
  if (isCaptureStudioReady()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onRegister = () => resolve();
    registerWaiters.push(onRegister);
    setTimeout(() => {
      const i = registerWaiters.indexOf(onRegister);
      if (i >= 0) registerWaiters.splice(i, 1);
      if (!isCaptureStudioReady()) {
        reject(new Error(`CaptureStudio did not register within ${ timeoutMs }ms.`));
      }
    }, timeoutMs);
  });
}

/** Wire up the register/reply IPC endpoints. Call once at app startup. */
export function registerCaptureStudioRpc(): void {
  ipcMain.handle('capture-studio:get-sources', async() => {
    const display = screen.getPrimaryDisplay();
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: Math.min(640, display.size.width), height: Math.min(360, display.size.height) },
      fetchWindowIcons: true,
    });

    return sources.map(source => ({ id: source.id, name: source.name, thumbnailDataUrl: source.thumbnail.toDataURL() }));
  });

  ipcMain.on(RECORDING_STATE, (event: Electron.IpcMainEvent, state: { recording?: boolean; sessionDir?: string | null }) => {
    const wasRecording = captureGate.isRecording(event.sender);
    if (activeContents !== event.sender && !wasRecording) return;
    const recording = state?.recording === true;
    captureGate.setRecording(event.sender, recording);
    if (activeContents === event.sender) broadcastRecordingState(recording);
    if (wasRecording && !recording && state?.sessionDir) {
      import('@pkg/main/sullaFilesCapture')
        .then(({ getSullaFilesCaptureService }) => getSullaFilesCaptureService().saveRecording(state.sessionDir!))
        .catch(error => console.warn('[CaptureStudioRpc] could not save recording to Files:', error));
    }
  });

  ipcMain.on(RPC_REGISTER, (event: Electron.IpcMainEvent) => {
    activeContents = event.sender;
    console.log('[CaptureStudioRpc] registered wc id=', event.sender.id);
    // Notify everything waiting for a CaptureStudio to come up.
    const waiters = registerWaiters.splice(0);
    for (const fn of waiters) {
      try { fn(); } catch { /* ignore */ }
    }
    // If the renderer goes away, clear our reference + reject pending.
    event.sender.once('destroyed', () => {
      captureGate.setRecording(event.sender, false);
      if (activeContents === event.sender) {
        activeContents = null;
        broadcastRecordingState(false);
      }
      for (const [id, p] of pending) {
        if (p.sender !== event.sender) continue;
        clearTimeout(p.timer);
        p.releaseStart?.();
        p.reject(new Error('CaptureStudio window closed before reply.'));
        pending.delete(id);
      }
    });
  });

  ipcMain.on(RPC_UNREGISTER, (event: Electron.IpcMainEvent) => {
    if (activeContents === event.sender) {
      activeContents = null;
      broadcastRecordingState(false);
      console.log('[CaptureStudioRpc] unregistered');
    }
  });

  ipcMain.on(RPC_REPLY, (event: Electron.IpcMainEvent, reply: RpcReply) => {
    if (!reply || typeof reply.rpcId !== 'string') return;
    const p = pending.get(reply.rpcId);
    if (!p || p.sender !== event.sender) return;
    if (p.releaseStart && reply.ok && (reply.result as { started?: boolean } | undefined)?.started === true) {
      captureGate.setRecording(event.sender, true);
    }
    p.releaseStart?.();
    clearTimeout(p.timer);
    pending.delete(reply.rpcId);
    if (reply.ok) p.resolve(reply.result);
    else p.reject(new Error(reply.error || 'CaptureStudio RPC failed.'));
  });

  // Also clean up when the window itself is closed.
  BrowserWindow.getAllWindows().forEach((w) => {
    w.on('closed', () => {
      if (activeContents && activeContents.isDestroyed()) activeContents = null;
    });
  });
}
