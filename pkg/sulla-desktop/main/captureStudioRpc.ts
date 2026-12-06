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
 *      Main records the renderer document as the active bridge target.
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

import { BrowserWindow, desktopCapturer, ipcMain, screen, type WebContents } from 'electron';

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

interface RendererDocument {
  contents: WebContents;
  frame: Electron.WebFrameMain;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject:  (reason: Error) => void;
  timer:   ReturnType<typeof setTimeout>;
  document: RendererDocument;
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

export class CaptureStudioRpc {
  private activeDocument: RendererDocument | null = null;
  private readonly documents = new Map<WebContents, RendererDocument>();
  private readonly pending = new Map<string, PendingRpc>();
  private readonly registerWaiters: Array<() => void> = [];

  constructor(
    private readonly captureGate: CredentialCaptureGate,
    private readonly browserSurfaces: CredentialFilledBrowserSurfaces,
  ) {}

  getContents(): WebContents | null {
    return this.activeDocument && !this.activeDocument.contents.isDestroyed() ? this.activeDocument.contents : null;
  }

  isReady(): boolean {
    return this.getContents() !== null;
  }

  isRecording(): boolean {
    return this.activeDocument !== null && this.captureGate.isRecording(this.activeDocument);
  }

  private broadcastRecordingState(value: boolean): void {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(RECORDING_STATE, { recording: value });
    }
  }

  private senderDocument(event: Electron.IpcMainEvent): RendererDocument | undefined {
    const document = this.documents.get(event.sender);
    return document && event.senderFrame === document.frame ? document : undefined;
  }

  private registerDocument(event: Electron.IpcMainEvent): void {
    const { sender, senderFrame } = event;
    if (!senderFrame || senderFrame !== sender.mainFrame) return;
    let document = this.senderDocument(event);
    if (!document) {
      document = { contents: sender, frame: senderFrame };
      this.documents.set(sender, document);
      this.watchDocument(document);
    }
    this.activeDocument = document;
    console.log('[CaptureStudioRpc] registered wc id=', sender.id);
    for (const fn of this.registerWaiters.splice(0)) fn();
  }

  private watchDocument(document: RendererDocument): void {
    const { contents } = document;
    const release = () => {
      contents.removeListener('did-navigate', release);
      contents.removeListener('render-process-gone', release);
      contents.removeListener('destroyed', release);
      this.documents.delete(contents);
      this.captureGate.setRecording(document, false);
      if (this.activeDocument === document) {
        this.activeDocument = null;
        this.broadcastRecordingState(false);
      }
      for (const [id, rpc] of this.pending) {
        if (rpc.document !== document) continue;
        this.pending.delete(id);
        clearTimeout(rpc.timer);
        rpc.releaseStart?.();
        rpc.reject(new Error('CaptureStudio renderer document was replaced or closed before reply.'));
      }
    };
    // did-navigate is a committed main-frame navigation (including reload).
    // Subframe and in-page navigation leave the owning document alive.
    contents.on('did-navigate', release);
    contents.on('render-process-gone', release);
    contents.on('destroyed', release);
  }

  /**
   * Call a CaptureStudio renderer command. Resolves with the renderer's
   * result or rejects with an Error. Auto-opens CaptureStudio if it isn't
   * currently registered; the caller blocks until the new renderer's
   * listener comes up (or openWaitMs elapses).
   */
  async call<T = unknown>(
    command: string,
    params: Record<string, unknown> = {},
    opts: CallOptions = {},
  ): Promise<T> {
    const { timeoutMs = 10_000, openWaitMs = 6_000 } = opts;

    if (!this.isReady()) {
      // Bring up the window if it's missing. openCaptureStudio() creates
      // or focuses. Either way, the renderer will dispatch RPC_REGISTER
      // once it mounts.
      openCaptureStudio();
      await this.waitForRegister(openWaitMs);
    }

    const document = this.activeDocument;
    if (!document || document.contents.isDestroyed()) {
      throw new Error('CaptureStudio renderer did not come up.');
    }

    // Unlike list/setup, screen.set uses a supplied source ID and never goes
    // through the thumbnail IPC. Check again here, after any renderer wait.
    if (command === 'screen.set' && this.browserSurfaces.hasLiveTaint()) {
      throw new Error(CredentialCaptureGate.blockedCapture);
    }

    const rpcId = `rpc_${ Date.now() }_${ Math.random().toString(36).slice(2, 8) }`;

    // Renderer startup/acquisition is asynchronous. Block fills from dispatch
    // until the renderer reports a result (even if the agent's wait times out).
    const releaseStart = command === 'recorder.start' ? this.captureGate.beginRecordingStart(this.browserSurfaces) : undefined;
    if (releaseStart === null) {
      return { started: false, reason: CredentialCaptureGate.blockedCapture } as T;
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!releaseStart) this.pending.delete(rpcId);
        reject(new Error(`CaptureStudio RPC "${ command }" timed out after ${ timeoutMs }ms.`));
      }, timeoutMs);

      this.pending.set(rpcId, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
        document,
        releaseStart,
      });

      try {
        document.contents.send(RPC_REQUEST, { rpcId, command, params });
      } catch (error) {
        this.pending.delete(rpcId);
        clearTimeout(timer);
        releaseStart?.();
        reject(error);
      }
    });
  }

  private waitForRegister(timeoutMs: number): Promise<void> {
    if (this.isReady()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onRegister = () => resolve();
      this.registerWaiters.push(onRegister);
      setTimeout(() => {
        const i = this.registerWaiters.indexOf(onRegister);
        if (i >= 0) this.registerWaiters.splice(i, 1);
        if (!this.isReady()) {
          reject(new Error(`CaptureStudio did not register within ${ timeoutMs }ms.`));
        }
      }, timeoutMs);
    });
  }

  private async listSources() {
    const revision = this.browserSurfaces.beginRead();
    if (revision === null) throw new Error(CredentialCaptureGate.blockedCapture);

    const display = screen.getPrimaryDisplay();
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: Math.min(640, display.size.width), height: Math.min(360, display.size.height) },
      fetchWindowIcons: true,
    });

    if (!this.browserSurfaces.canPublish(revision)) throw new Error(CredentialCaptureGate.blockedCapture);
    return sources.map(source => ({ id: source.id, name: source.name, thumbnailDataUrl: source.thumbnail.toDataURL() }));
  }

  /** Wire up the register/reply IPC endpoints. Call once at app startup. */
  registerHandlers(): void {
    ipcMain.handle('capture-studio:get-sources', () => this.listSources());

    ipcMain.on(RECORDING_STATE, (event: Electron.IpcMainEvent, state: { recording?: boolean; sessionDir?: string | null }) => {
      const document = this.senderDocument(event);
      if (!document) return;
      const wasRecording = this.captureGate.isRecording(document);
      const recording = state?.recording === true;
      this.captureGate.setRecording(document, recording);
      if (this.activeDocument === document) this.broadcastRecordingState(recording);
      if (wasRecording && !recording && state?.sessionDir) {
        import('@pkg/main/sullaFilesCapture')
          .then(({ getSullaFilesCaptureService }) => getSullaFilesCaptureService().saveRecording(state.sessionDir!))
          .catch(error => console.warn('[CaptureStudioRpc] could not save recording to Files:', error));
      }
    });

    ipcMain.on(RPC_REGISTER, (event: Electron.IpcMainEvent) => this.registerDocument(event));

    ipcMain.on(RPC_UNREGISTER, (event: Electron.IpcMainEvent) => {
      const document = this.senderDocument(event);
      if (document && this.activeDocument === document) {
        this.activeDocument = null;
        this.broadcastRecordingState(false);
        console.log('[CaptureStudioRpc] unregistered');
      }
    });

    ipcMain.on(RPC_REPLY, (event: Electron.IpcMainEvent, reply: RpcReply) => {
      if (!reply || typeof reply.rpcId !== 'string') return;
      const p = this.pending.get(reply.rpcId);
      if (!p || p.document !== this.senderDocument(event)) return;
      if (p.releaseStart && reply.ok && (reply.result as { started?: boolean } | undefined)?.started === true) {
        this.captureGate.setRecording(p.document, true);
      }
      p.releaseStart?.();
      clearTimeout(p.timer);
      this.pending.delete(reply.rpcId);
      if (reply.ok) p.resolve(reply.result);
      else p.reject(new Error(reply.error || 'CaptureStudio RPC failed.'));
    });

  }
}

const rpc = new CaptureStudioRpc(CredentialCaptureGate.processWide(), new CredentialFilledBrowserSurfaces());

export function getCaptureStudioContents(): WebContents | null { return rpc.getContents(); }
export function isCaptureStudioReady(): boolean { return rpc.isReady(); }
export function getCaptureStudioRecordingState(): boolean { return rpc.isRecording(); }
export function registerCaptureStudioRpc(): void { rpc.registerHandlers(); }

export function callCaptureStudio<T = unknown>(
  command: string, params?: Record<string, unknown>, opts?: CallOptions,
): Promise<T> {
  return rpc.call<T>(command, params, opts);
}
