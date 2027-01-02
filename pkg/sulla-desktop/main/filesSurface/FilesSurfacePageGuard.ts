// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Installs the document-local interaction guard used by agent-owned Files surfaces. */
export class FilesSurfacePageGuard {
  static installInCurrentWindow(): void {
    FilesSurfacePageGuard.installInPage();
  }

  static rendererSource(): string {
    return `(${ FilesSurfacePageGuard.installInPage.toString() })()`;
  }

  /** Keep this a function expression: its source is serialized for document injection. */
  private static readonly installInPage = function(): void {
    type ClipboardRecord = Record<string, string>;
    type SurfaceState = {
      version: number;
      confirmDefault: boolean;
      dialogs: Array<{ type: string; message: string; result?: boolean | null; at: number }>;
      clipboard: ClipboardRecord;
    };

    const GUARD_KEY = '__sullaFilesSurfacePageGuardInstalled';
    const root = window as Window & {
      __sullaFilesSurfaceState?: SurfaceState;
      __sullaFilesSurfacePageGuardInstalled?: boolean;
    };
    let state = root.__sullaFilesSurfaceState;
    if (!state || typeof state !== 'object') {
      state = { version: 1, confirmDefault: false, dialogs: [], clipboard: {} };
      Object.defineProperty(root, '__sullaFilesSurfaceState', { configurable: false, value: state });
    } else if (state.version !== 1) {
      state.version = 1;
      state.confirmDefault = false;
      state.dialogs = [];
      state.clipboard = {};
    }
    if (typeof state.confirmDefault !== 'boolean') state.confirmDefault = false;
    if (!Array.isArray(state.dialogs)) state.dialogs = [];
    if (!state.clipboard || typeof state.clipboard !== 'object') state.clipboard = {};

    const stripIframeModals = function(frame: HTMLIFrameElement): void {
      const sandbox = frame.getAttribute('sandbox');
      if (!sandbox || !sandbox.split(/\s+/u).some(token => token.toLowerCase() === 'allow-modals')) return;
      frame.setAttribute('sandbox', sandbox.split(/\s+/u).filter(token => token.toLowerCase() !== 'allow-modals').join(' '));
    };
    if (root[GUARD_KEY]) {
      for (const frame of Array.from(document.querySelectorAll('iframe'))) stripIframeModals(frame);
      return;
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
    const blockShowPicker = function(this: HTMLInputElement | HTMLSelectElement): void {
      recordDialog('picker', this instanceof HTMLSelectElement ? 'select' : this.type, false);
    };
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

    root[GUARD_KEY] = true;
  };
}
