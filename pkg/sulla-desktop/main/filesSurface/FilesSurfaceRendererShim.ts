// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContents } from 'electron';

/** Installs interaction guards only in an agent-owned Files surface renderer. */
export class FilesSurfaceRendererShim {
  private readonly targetMessageListeners = new Map<WebContents, (event: Electron.Event, method: string, params: unknown, sessionId?: string) => void>();

  async install(contents: WebContents): Promise<void> {
    if (contents.isDestroyed()) throw new Error('Files surface is closed');
    await contents.executeJavaScript(this.rendererSource());
  }

  async installBeforeNavigation(contents: WebContents): Promise<void> {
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
      await contents.debugger.sendCommand('Page.enable');
      await contents.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
      await contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true });
      await contents.debugger.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    } catch (error) {
      this.removeBeforeNavigation(contents);
      throw error;
    }
  }

  removeBeforeNavigation(contents: WebContents): void {
    const listener = this.targetMessageListeners.get(contents);
    if (!listener) return;
    this.targetMessageListeners.delete(contents);
    contents.debugger.removeListener('message', listener);
    if (!contents.isDestroyed() && contents.debugger.isAttached()) {
      void contents.debugger.sendCommand('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => undefined);
    }
  }

  private rendererSource(): string {
    return `(${ this.installInPage.toString() })()`;
  }

  private async installAttachedTarget(contents: WebContents, sessionId: string, isFrame: boolean, source: string): Promise<void> {
    try {
      if (isFrame) {
        await contents.debugger.sendCommand('Page.enable', {}, sessionId);
        await contents.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId);
        await contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true }, sessionId);
        await contents.debugger.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
      }
    } catch {
      // Resume the target even if an unsupported child target could not take the shim.
    } finally {
      await contents.debugger.sendCommand('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
    }
  }

  /**
   * Main-process backstop: a native file chooser is intercepted and never accepted, and any JavaScript dialog the
   * in-page shim missed (initial about:blank frames, a debugger re-attach gap) is answered without showing on screen.
   */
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
      await contents.debugger.sendCommand('Page.handleJavaScriptDialog', { accept }, sessionId).catch(() => undefined);
    }
    await this.recordDialog(contents, `native-${ type }`, String(params.message ?? ''), accept);
  }

  async recordDialog(contents: WebContents, type: string, message: string, result: boolean | null = false): Promise<void> {
    if (contents.isDestroyed()) return;
    const entry = JSON.stringify({ type, message: String(message).slice(0, 4_000), result, at: Date.now() });
    await contents.executeJavaScript(`(() => {
      const root = window;
      const state = root.__sullaFilesSurfaceState;
      if (!state || !Array.isArray(state.dialogs)) return;
      state.dialogs.push(${ entry });
      if (state.dialogs.length > 100) state.dialogs.splice(0, state.dialogs.length - 100);
    })()`).catch(() => undefined);
  }

  /** Must stay a function expression: its source is injected into the page, and method syntax would not parse there. */
  private readonly installInPage = function(): void {
    type ClipboardRecord = Record<string, string>;
    type SurfaceState = { version: number; confirmDefault: boolean; dialogs: Array<{ type: string; message: string; result?: boolean | null; at: number }>; clipboard: ClipboardRecord };
    const root = window as Window & { __sullaFilesSurfaceState?: SurfaceState };
    let state = root.__sullaFilesSurfaceState;
    if (!state || state.version !== 1) {
      state = { version: 1, confirmDefault: false, dialogs: [], clipboard: {} };
      Object.defineProperty(root, '__sullaFilesSurfaceState', { configurable: false, value: state });
    }
    const recordDialog = (type: string, message: unknown, result?: boolean | null): void => {
      state!.dialogs.push({ type, message: String(message ?? '').slice(0, 4_000), ...(result !== undefined ? { result } : {}), at: Date.now() });
      if (state!.dialogs.length > 100) state!.dialogs.splice(0, state!.dialogs.length - 100);
    };

    window.alert = (message?: unknown): void => { recordDialog('alert', message); };
    window.confirm = (message?: string): boolean => {
      const result = state!.confirmDefault;
      recordDialog('confirm', message, result);
      return result;
    };
    window.prompt = (message?: string): string | null => { recordDialog('prompt', message, null); return null; };
    window.print = (): void => { recordDialog('print', ''); };

    const nativeSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name: string, value: string): void {
      if (this instanceof HTMLIFrameElement && name.toLowerCase() === 'sandbox') {
        value = value.split(/\s+/u).filter(token => token.toLowerCase() !== 'allow-modals').join(' ');
      }
      nativeSetAttribute.call(this, name, value);
    };
    const stripIframeModals = (frame: HTMLIFrameElement): void => {
      const sandbox = frame.getAttribute('sandbox');
      if (!sandbox || !sandbox.split(/\s+/u).some(token => token.toLowerCase() === 'allow-modals')) return;
      nativeSetAttribute.call(frame, 'sandbox', sandbox.split(/\s+/u).filter(token => token.toLowerCase() !== 'allow-modals').join(' '));
    };
    for (const frame of Array.from(document.querySelectorAll('iframe'))) stripIframeModals(frame);
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes' && record.target instanceof HTMLIFrameElement) stripIframeModals(record.target);
        for (const node of Array.from(record.addedNodes)) {
          if (node instanceof HTMLIFrameElement) stripIframeModals(node);
          else if (node instanceof Element) for (const frame of Array.from(node.querySelectorAll('iframe'))) stripIframeModals(frame);
        }
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['sandbox'] });

    const nativeControls = 'select,input[type="color"],input[type="date"],input[type="time"],input[type="datetime-local"],input[type="month"],input[type="week"],input[type="file"]';
    const blockNativePopup = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(nativeControls)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
    };
    document.addEventListener('mousedown', blockNativePopup, true);
    document.addEventListener('click', blockNativePopup, true);
    document.addEventListener('keydown', blockNativePopup, true);

    // Script-driven pickers never pass through document listeners (detached inputs, showPicker()), so neutralize them at the prototype.
    const pickerInputTypes = new Set(['file', 'color', 'date', 'time', 'datetime-local', 'month', 'week']);
    const nativeInputClick = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function(this: HTMLInputElement): void {
      if (pickerInputTypes.has(String(this.type).toLowerCase())) { recordDialog('picker', this.type, false); return; }
      nativeInputClick.call(this);
    };
    const blockShowPicker = function(this: HTMLInputElement | HTMLSelectElement): void { recordDialog('picker', this instanceof HTMLSelectElement ? 'select' : this.type, false); };
    if ('showPicker' in HTMLInputElement.prototype) HTMLInputElement.prototype.showPicker = blockShowPicker;
    if ('showPicker' in HTMLSelectElement.prototype) (HTMLSelectElement.prototype as HTMLSelectElement & { showPicker: () => void }).showPicker = blockShowPicker;

    const copyEntries = (): ClipboardRecord => ({ ...state!.clipboard });
    const writeClipboard = (values: ClipboardRecord): void => { state!.clipboard = { ...values }; };
    const clipboard = {
      readText: async(): Promise<string> => state!.clipboard['text/plain'] ?? '',
      writeText: async(text: string): Promise<void> => { writeClipboard({ ...state!.clipboard, 'text/plain': String(text) }); },
      read: async(): Promise<unknown[]> => {
        const entries = copyEntries();
        if (!Object.keys(entries).length) return [];
        const items = Object.fromEntries(Object.entries(entries).map(([type, value]) => {
          if (type.startsWith('text/')) return [type, new Blob([value], { type })];
          const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0));
          return [type, new Blob([bytes], { type })];
        }));
        return [new ClipboardItem(items)];
      },
      write: async(items: Array<{ types?: string[]; getType?: (type: string) => Promise<Blob> }>): Promise<void> => {
        const entries: ClipboardRecord = {};
        for (const item of items ?? []) for (const type of item.types ?? []) {
          if (!item.getType) continue;
          const blob = await item.getType(type);
          if (type.startsWith('text/')) entries[type] = await blob.text();
          else {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            let binary = '';
            for (const byte of bytes) binary += String.fromCharCode(byte);
            entries[type] = btoa(binary);
          }
        }
        writeClipboard(entries);
      },
    };
    try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard }); } catch { /* the surface remains protected by the permission handler and execCommand shim */ }

    const originalExecCommand = Document.prototype.execCommand;
    Document.prototype.execCommand = function(command: string, showUI?: boolean, value?: string): boolean {
      const kind = String(command).toLowerCase();
      if (!['copy', 'cut', 'paste'].includes(kind)) return originalExecCommand.call(this, command, showUI, value);
      const target = this.activeElement ?? this.body;
      const transfer = new DataTransfer();
      if (kind === 'paste') for (const [type, text] of Object.entries(copyEntries())) transfer.setData(type, text);
      const event = new ClipboardEvent(kind, { clipboardData: transfer, bubbles: true, cancelable: true, composed: true });
      target?.dispatchEvent(event);
      if (kind !== 'paste') {
        const values: ClipboardRecord = {};
        for (const type of transfer.types) values[type] = transfer.getData(type);
        writeClipboard(values);
      }
      return event.defaultPrevented || transfer.types.length > 0;
    };
  };
}
