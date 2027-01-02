// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContents } from 'electron';

import { FilesSurfaceAsyncGuard } from './FilesSurfaceAsyncGuard';
import { FilesSurfacePageGuard } from './FilesSurfacePageGuard';

/** Installs interaction guards only in an agent-owned Files surface renderer. */
export class FilesSurfaceRendererShim {
  private readonly targetMessageListeners = new Map<WebContents, (event: Electron.Event, method: string, params: unknown, sessionId?: string) => void>();

  async install(contents: WebContents): Promise<void> {
    if (contents.isDestroyed()) throw new Error('Files surface is closed');
    await FilesSurfaceAsyncGuard.executeJavaScript(contents, this.rendererSource(), 4_000);
  }

  async installCdpGuards(contents: WebContents): Promise<void> {
    if (contents.isDestroyed() || !contents.debugger.isAttached()) throw new Error('Files surface debugger is not attached');
    if (this.targetMessageListeners.has(contents)) return;
    const source = this.rendererSource();
    const onMessage = (_event: Electron.Event, method: string, rawParams: unknown, eventSessionId?: string): void => {
      if (method === 'Page.javascriptDialogOpening' || method === 'Page.fileChooserOpened') {
        void this.backstopNativeDialog(contents, method, rawParams, eventSessionId);
        return;
      }
      if (method !== 'Target.attachedToTarget' || !rawParams || typeof rawParams !== 'object') return;
      const params = rawParams as { sessionId?: unknown; targetInfo?: { type?: unknown } };
      if (typeof params.sessionId !== 'string') return;
      void this.installAttachedTarget(contents, params.sessionId, params.targetInfo?.type === 'iframe', source);
    };
    this.targetMessageListeners.set(contents, onMessage);
    contents.debugger.on('message', onMessage);
    try {
      await this.sendBounded(contents, 'Page.enable');
      await this.sendBounded(contents, 'Page.setInterceptFileChooserDialog', { enabled: true });
      await this.sendBounded(contents, 'Page.addScriptToEvaluateOnNewDocument', { source });
      await this.sendBounded(contents, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    } catch (error) {
      this.removeCdpGuards(contents);
      throw error;
    }
  }

  removeCdpGuards(contents: WebContents): void {
    const listener = this.targetMessageListeners.get(contents);
    if (listener) {
      this.targetMessageListeners.delete(contents);
      if (!contents.isDestroyed()) {
        try { contents.debugger.removeListener('message', listener); } catch { /* destroyed */ }
      }
    }
    if (!contents.isDestroyed() && contents.debugger.isAttached()) {
      void this.sendBounded(contents, 'Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => undefined);
    }
  }

  private rendererSource(): string {
    return FilesSurfacePageGuard.rendererSource();
  }

  private async installAttachedTarget(contents: WebContents, sessionId: string, isFrame: boolean, source: string): Promise<void> {
    try {
      if (isFrame) {
        await this.sendBounded(contents, 'Page.enable', {}, sessionId);
        await this.sendBounded(contents, 'Page.setInterceptFileChooserDialog', { enabled: true }, sessionId);
        await this.sendBounded(contents, 'Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
        await this.sendBounded(contents, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
      }
    } catch {
      // Resume the target even if an unsupported child target could not take the shim.
    } finally {
      if (!contents.isDestroyed() && contents.debugger.isAttached()) {
        await FilesSurfaceAsyncGuard.sendCommand(contents, 'Runtime.runIfWaitingForDebugger', {}, sessionId, 3_000).catch(() => undefined);
      }
    }
  }

  /** Main-process backstop for dialogs the in-page guard missed during navigation or a debugger gap. */
  private async backstopNativeDialog(contents: WebContents, method: string, rawParams: unknown, sessionId?: string): Promise<void> {
    if (contents.isDestroyed()) return;
    const params = (rawParams && typeof rawParams === 'object' ? rawParams : {}) as { type?: unknown; message?: unknown; mode?: unknown };
    if (method === 'Page.fileChooserOpened') {
      await this.recordDialog(contents, 'file-chooser', String(params.mode ?? 'selectSingle'), false);
      return;
    }
    const type = typeof params.type === 'string' ? params.type : 'alert';
    const accept = type === 'beforeunload';
    if (contents.debugger.isAttached()) {
      await FilesSurfaceAsyncGuard.sendCommand(contents, 'Page.handleJavaScriptDialog', { accept }, sessionId, 4_000).catch(() => undefined);
    }
    await this.recordDialog(contents, `native-${ type }`, String(params.message ?? ''), accept);
  }

  async recordDialog(contents: WebContents, type: string, message: string, result: boolean | null = false): Promise<void> {
    if (contents.isDestroyed()) return;
    const entry = JSON.stringify({ type, message: String(message).slice(0, 4_000), result, at: Date.now() });
    await FilesSurfaceAsyncGuard.executeJavaScript(contents, `(() => {
      const root = window;
      const state = root.__sullaFilesSurfaceState;
      if (!state || !Array.isArray(state.dialogs)) return;
      state.dialogs.push(${ entry });
      if (state.dialogs.length > 100) state.dialogs.splice(0, state.dialogs.length - 100);
    })()`, 4_000).catch(() => undefined);
  }

  private sendBounded(contents: WebContents, method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    return FilesSurfaceAsyncGuard.sendCommand(contents, method, params, sessionId, 4_000);
  }
}
