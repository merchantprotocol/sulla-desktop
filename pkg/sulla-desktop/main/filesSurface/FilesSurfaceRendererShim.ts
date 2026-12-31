// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContents } from 'electron';

/** Installs interaction guards only in an agent-owned Files surface renderer. */
export class FilesSurfaceRendererShim {
  async install(contents: WebContents): Promise<void> {
    if (contents.isDestroyed()) throw new Error('Files surface is closed');
    await contents.executeJavaScript(`(${ this.installInPage.toString() })()`);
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

    const nativeControls = 'select,input[type="color"],input[type="date"],input[type="time"],input[type="file"]';
    const blockNativePopup = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(nativeControls)) return;
      event.preventDefault();
    };
    document.addEventListener('mousedown', blockNativePopup, true);
    document.addEventListener('click', blockNativePopup, true);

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
