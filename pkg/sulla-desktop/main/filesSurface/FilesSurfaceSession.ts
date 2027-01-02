// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { screen, type BrowserWindow, type WebContents } from 'electron';

import { AgentScreenshotCapture } from '@pkg/main/browserTabs/AgentScreenshotCapture';
import { AgentViewportPolicy, type AgentViewport } from '@pkg/main/browserTabs/AgentViewportPolicy';
import { DesktopTabScreenshotStore } from '@pkg/main/desktopTabs/DesktopTabScreenshotStore';
import { ParkedViewportEmulation } from '@pkg/main/browserTabs/ParkedViewportEmulation';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

import { FilesSurfaceAsyncGuard } from './FilesSurfaceAsyncGuard';
import { FilesSurfaceRendererShim } from './FilesSurfaceRendererShim';

export interface FilesSurfaceModifiers {
  shift?: boolean;
  meta?:  boolean;
  ctrl?:  boolean;
  alt?:   boolean;
}

interface InputPoint { x: number; y: number }
interface KeyDescriptor { key: string; code: string; virtualKey: number; text?: string }
interface FilesSurfaceDocument { fileId: string; path: string; collectionId: string }

interface FilesSurfaceSessionOptions {
  id: string;
  callerId: string;
  documentFile: FilesSurfaceDocument;
  owner: BrowserWindow;
  contents: WebContents;
  tabManager: InternalTabViewManager;
  viewports: AgentViewportPolicy;
  emulation: ParkedViewportEmulation;
  screenshots: AgentScreenshotCapture;
  screenshotStore: DesktopTabScreenshotStore;
  shim: FilesSurfaceRendererShim;
  viewport: AgentViewport;
  confirmDefault: boolean;
  onTerminated: () => void;
}

/** One isolated, owner-bound renderer plus its private input and clipboard state. */
export class FilesSurfaceSession {
  private readonly clipboard = new Map<string, string>();
  private debuggerOwned = false;
  private disposed = false;
  private initialized = false;
  private preparing?: Promise<void>;
  private confirmDefault: boolean;
  private lastCapturedViewport?: AgentViewport;
  private readonly asyncGuard = new FilesSurfaceAsyncGuard();

  readonly id: string;
  readonly callerId: string;
  private readonly documentFile: FilesSurfaceDocument;
  private readonly owner: BrowserWindow;
  private readonly contents: WebContents;
  private readonly tabManager: InternalTabViewManager;
  private readonly viewports: AgentViewportPolicy;
  private readonly emulation: ParkedViewportEmulation;
  private readonly screenshots: AgentScreenshotCapture;
  private readonly screenshotStore: DesktopTabScreenshotStore;
  private readonly shim: FilesSurfaceRendererShim;
  private viewport: AgentViewport;
  private readonly onTerminated: () => void;

  constructor(options: FilesSurfaceSessionOptions) {
    this.id = options.id;
    this.callerId = options.callerId;
    this.documentFile = options.documentFile;
    this.owner = options.owner;
    this.contents = options.contents;
    this.tabManager = options.tabManager;
    this.viewports = options.viewports;
    this.emulation = options.emulation;
    this.screenshots = options.screenshots;
    this.screenshotStore = options.screenshotStore;
    this.shim = options.shim;
    this.viewport = options.viewport;
    this.confirmDefault = options.confirmDefault;
    this.onTerminated = options.onTerminated;

    this.contents.once('destroyed', () => {
      this.dispose();
      this.onTerminated();
    });
    this.contents.on('render-process-gone', () => this.terminate());
    this.contents.on('will-prevent-unload', event => event.preventDefault());
    this.contents.debugger.on('detach', () => {
      if (this.disposed || !this.initialized) return;
      this.debuggerOwned = false;
      this.shim.removeCdpGuards(this.contents);
      if (!this.contents.isDestroyed() && !this.contents.isLoading()) {
        void this.prepareRenderer().catch(() => this.terminate());
      }
    });
    this.contents.on('did-finish-load', () => {
      if (this.disposed || !this.initialized) return;
      void this.prepareRenderer().catch(() => this.terminate());
    });
  }

  async initialize(): Promise<void> {
    await this.waitForLoad(() => this.tabManager.startAgentFilesSurface(this.id));
    await this.prepareRenderer();
    this.initialized = true;
    await this.waitForEditorReady();
    this.assertLive();
    this.applyViewport(this.viewport);
  }

  get fileId(): string { return this.currentDocumentFile().fileId }
  get filePath(): string { return this.currentDocumentFile().path }
  get collectionId(): string { return this.currentDocumentFile().collectionId }

  get currentViewport(): AgentViewport { return { ...this.viewport } }

  async read(): Promise<Record<string, unknown>> {
    return this.asyncGuard.enqueue(async() => {
      this.assertLive();
      const page = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => {
        const labelFor = element => element.getAttribute('aria-label') || element.getAttribute('title') ||
          element.innerText || element.value || element.getAttribute('placeholder') || '';
        const isVisible = element => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const active = document.activeElement;
        const focused = active ? {
          tag: active.tagName.toLowerCase(), id: active.id || '', role: active.getAttribute('role') || '',
          ariaLabel: active.getAttribute('aria-label') || '', contentEditable: active.isContentEditable,
          value: typeof active.value === 'string' ? active.value.slice(0, 4000) : undefined,
          text: (active.innerText || active.textContent || '').slice(0, 4000),
        } : null;
        const controls = Array.from(document.querySelectorAll('button,input,textarea,select,[role="button"],[contenteditable="true"]'))
          .filter(isVisible).slice(0, 200).map(element => ({
            tag: element.tagName.toLowerCase(), type: element.getAttribute('type') || '',
            label: String(labelFor(element)).trim().slice(0, 250), value: typeof element.value === 'string' ? element.value.slice(0, 1000) : '',
            role: element.getAttribute('role') || '', disabled: !!element.disabled,
            checked: typeof element.checked === 'boolean' ? element.checked : undefined,
          }));
        return { title: document.title, visibleText: (document.body?.innerText || '').slice(0, 30000), focusedElement: focused, controls };
      })()`);
      return page as Record<string, unknown>;
    });
  }

  async click(selector?: string, x?: number, y?: number, clickCount = 1): Promise<{ x: number; y: number; selector?: string; clickCount: number }> {
    return this.asyncGuard.enqueue(async() => {
      this.assertLive();
      if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 2) throw new Error('clickCount must be 1 or 2');
      const point = await this.resolvePoint(selector, x, y);
      await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount });
      await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount });
      return { ...point, ...(selector ? { selector } : {}), clickCount };
    });
  }

  async hover(selector?: string, x?: number, y?: number): Promise<{ x: number; y: number; selector?: string }> {
    return this.asyncGuard.enqueue(async() => {
      this.assertLive();
      const point = await this.resolvePoint(selector, x, y);
      await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      return { ...point, ...(selector ? { selector } : {}) };
    });
  }

  async type(text: string): Promise<{ characters: number }> {
    return this.asyncGuard.enqueue(async() => {
      this.assertLive();
      if (typeof text !== 'string' || text.length > 100_000) throw new Error('text must be a string no longer than 100,000 characters');
      if (await this.hasNativePickerFocus()) throw new Error('Keyboard input is unavailable for native picker controls on the hidden Files surface; use files_surface_set_value instead.');
      const lines = text.replace(/\r\n?/gu, '\n').split('\n');
      for (let index = 0; index < lines.length; index++) {
        if (lines[index]) {
          if (await this.hasEditableFocus()) {
            await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Input.insertText', { text: lines[index] });
          } else {
            const characters = Array.from(lines[index]);
            const first = characters.shift();
            if (first && first.length === 1) await this.dispatchKey(first, {});
            else if (first) await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Input.insertText', { text: first });
            const remainder = characters.join('');
            if (remainder) {
              if (await this.hasEditableFocus()) await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Input.insertText', { text: remainder });
              else for (const character of characters) await this.dispatchKey(character, {});
            }
          }
        }
        if (index < lines.length - 1) await this.dispatchKey('Enter', {});
      }
      return { characters: text.length };
    });
  }

  async press(key: string, modifiers: FilesSurfaceModifiers = {}): Promise<Record<string, unknown>> {
    return this.asyncGuard.enqueue(async() => {
      this.assertLive();
      if (await this.hasNativePickerFocus()) throw new Error('Keyboard input is unavailable for native picker controls on the hidden Files surface; use files_surface_set_value instead.');
      const normalized = this.normalizeKey(key);
      this.assertAllowedShortcut(normalized, modifiers);
      const shortcut = normalized.toLowerCase();
      if ((modifiers.meta || modifiers.ctrl) && !modifiers.alt && ['c', 'x', 'v'].includes(shortcut)) {
        if (shortcut === 'c') return this.copyInternal();
        if (shortcut === 'x') return this.cutInternal();
        return this.pasteInternal();
      }
      await this.dispatchKey(normalized, modifiers);
      return { pressed: normalized, modifiers: { ...modifiers } };
    });
  }

  async copy(): Promise<Record<string, unknown>> {
    return this.asyncGuard.enqueue(() => this.copyInternal());
  }

  async cut(): Promise<Record<string, unknown>> {
    return this.asyncGuard.enqueue(() => this.cutInternal());
  }

  async paste(): Promise<Record<string, unknown>> {
    return this.asyncGuard.enqueue(() => this.pasteInternal());
  }

  private async copyInternal(): Promise<Record<string, unknown>> {
    return this.dispatchClipboard('copy');
  }

  private async cutInternal(): Promise<Record<string, unknown>> {
    return this.dispatchClipboard('cut');
  }

  private async pasteInternal(): Promise<Record<string, unknown>> {
    this.assertLive();
    const data = await this.clipboardGetInternal();
    const serialized = JSON.stringify(data);
    await this.syncClipboardToRenderer(data);
    const result = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => {
      const target = document.activeElement || document.body;
      const transfer = new DataTransfer();
      const values = ${ serialized };
      for (const [type, value] of Object.entries(values)) transfer.setData(type, value);
      const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true, composed: true });
      target.dispatchEvent(event);
      return { defaultPrevented: event.defaultPrevented, target: target.tagName.toLowerCase(), types: Array.from(transfer.types) };
    })()`);
    const details = result as Record<string, unknown>;
    const handled = details.defaultPrevented === true;
    return { pasted: handled, handled, ...details };
  }

  async clipboardSet(data: Record<string, string>): Promise<{ types: string[] }> {
    return this.asyncGuard.enqueue(async() => {
      this.assertLive();
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('data must map clipboard MIME types to strings');
      this.clipboard.clear();
      for (const [type, value] of Object.entries(data)) {
        if (!type.trim() || type.length > 200 || typeof value !== 'string') throw new Error('clipboard data must use non-empty MIME types and string values');
        this.clipboard.set(type, value);
      }
      await this.syncClipboardToRenderer(Object.fromEntries(this.clipboard));
      return { types: [...this.clipboard.keys()] };
    });
  }

  async clipboardGet(): Promise<Record<string, string>> {
    return this.asyncGuard.enqueue(() => this.clipboardGetInternal());
  }

  private async clipboardGetInternal(): Promise<Record<string, string>> {
    this.assertLive();
    const pageClipboard = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `window.__sullaFilesSurfaceState?.clipboard ?? {}`);
    if (pageClipboard && typeof pageClipboard === 'object' && !Array.isArray(pageClipboard)) {
      this.clipboard.clear();
      for (const [type, value] of Object.entries(pageClipboard as Record<string, unknown>)) {
        if (typeof value === 'string') this.clipboard.set(type, value);
      }
    }
    return Object.fromEntries(this.clipboard);
  }

  async setValue(selector: string, value: string): Promise<Record<string, unknown>> {
    return this.asyncGuard.enqueue(async() => {
      this.assertLive();
      if (typeof selector !== 'string' || !selector.trim() || selector.length > 500) throw new Error('selector must be a non-empty CSS selector under 500 characters');
      if (typeof value !== 'string' || value.length > 10_000) throw new Error('value must be a string no longer than 10,000 characters');
      const selectorJson = JSON.stringify(selector);
      const valueJson = JSON.stringify(value);
      const result = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => {
        const element = document.querySelector(${ selectorJson });
        if (!element) throw new Error('No element matched selector');
        const supported = element instanceof HTMLSelectElement || (element instanceof HTMLInputElement && ['color','date','datetime-local','month','time','week'].includes(element.type));
        if (!supported) throw new Error('set_value supports select, color, date, time, month, week, and datetime-local controls only; file inputs are not supported');
        if (element.disabled) throw new Error('Cannot set a disabled control');
        const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, ${ valueJson });
        element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        element.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        return { tag: element.tagName.toLowerCase(), type: element.type || '', value: element.value };
      })()`);
      return result as Record<string, unknown>;
    });
  }

  async setConfirmDefault(value: boolean): Promise<{ confirm_default: boolean }> {
    return this.asyncGuard.enqueue(async() => {
      this.assertLive();
      if (typeof value !== 'boolean') throw new Error('confirm_default must be a boolean');
      this.confirmDefault = value;
      await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => { if (!window.__sullaFilesSurfaceState) throw new Error('Files surface safety shim is not installed'); window.__sullaFilesSurfaceState.confirmDefault = ${ value }; })()`);
      return { confirm_default: value };
    });
  }

  async dialogs(): Promise<Record<string, unknown>> {
    return this.asyncGuard.enqueue(async() => {
      this.assertLive();
      const result = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => ({ confirm_default: window.__sullaFilesSurfaceState?.confirmDefault ?? false, calls: window.__sullaFilesSurfaceState?.dialogs ?? [] }))()`);
      return result as Record<string, unknown>;
    });
  }

  async setViewport(viewport: AgentViewport): Promise<AgentViewport> {
    return this.asyncGuard.enqueue(async() => this.setViewportInternal(viewport));
  }

  private setViewportInternal(viewport: AgentViewport): AgentViewport {
    this.assertLive();
    this.viewport = this.viewports.validate(viewport);
    this.applyViewport(this.viewport);
    return { ...this.viewport };
  }

  async screenshot(viewport?: AgentViewport): Promise<Record<string, unknown>> {
    return this.asyncGuard.enqueue(() => FilesSurfaceAsyncGuard.withTimeout(async() => {
      this.assertLive();
      if (viewport) this.setViewportInternal(viewport);
      let capturedViewport: AgentViewport | undefined;
      const capture = await this.screenshots.capture(this.contents, once => {
        const captureViewport = this.viewports.resolve(this.contents, once);
        capturedViewport = captureViewport;
        this.viewport = captureViewport;
        this.applyViewport(captureViewport);
        return {
          parkedViewport: captureViewport,
          resized: !this.lastCapturedViewport || this.lastCapturedViewport.width !== captureViewport.width || this.lastCapturedViewport.height !== captureViewport.height,
          displayDpr: this.resolveDisplayDpr(),
          assertCurrent: () => this.assertLive(),
          release: () => undefined,
        };
      }, { format: 'png' });
      this.assertLive();
      if (capturedViewport) this.lastCapturedViewport = { ...capturedViewport };
      const image = Buffer.from(capture.base64, 'base64');
      const ref = await this.screenshotStore.savePng(image);
      return { ...ref };
    }, 15_000, 'Timed out capturing the Files surface screenshot'));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clipboard.clear();
    try { this.emulation.clear(this.contents); } catch { /* renderer teardown may have raced viewport cleanup */ }
    this.shim.removeCdpGuards(this.contents);
    if (this.debuggerOwned && !this.contents.isDestroyed() && this.contents.debugger.isAttached()) {
      try { this.contents.debugger.detach(); } catch { /* renderer teardown may already have detached it */ }
    }
  }

  private async dispatchClipboard(kind: 'copy' | 'cut'): Promise<Record<string, unknown>> {
    this.assertLive();
    await this.syncClipboardToRenderer(Object.fromEntries(this.clipboard));
    const type = JSON.stringify(kind);
    const result = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => {
      const target = document.activeElement || document.body;
      const transfer = new DataTransfer();
      const event = new ClipboardEvent(${ type }, { clipboardData: transfer, bubbles: true, cancelable: true, composed: true });
      target.dispatchEvent(event);
      const values = {};
      for (const mime of transfer.types) values[mime] = transfer.getData(mime);
      return { data: values, defaultPrevented: event.defaultPrevented, target: target.tagName.toLowerCase() };
    })()`);
    const data = (result as { data?: unknown })?.data;
    this.clipboard.clear();
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [mime, value] of Object.entries(data)) if (typeof value === 'string') this.clipboard.set(mime, value);
    }
    const details = result as Record<string, unknown>;
    const handled = details.defaultPrevented === true || this.clipboard.size > 0;
    await this.syncClipboardToRenderer(Object.fromEntries(this.clipboard));
    return { [kind === 'copy' ? 'copied' : 'cut']: handled, handled, ...details };
  }

  private async prepareRenderer(): Promise<void> {
    if (this.disposed || this.contents.isDestroyed()) throw new Error('Files surface is closed');
    if (this.preparing) return this.preparing;
    const preparing = (async() => {
      if (!this.contents.debugger.isAttached()) {
        this.contents.debugger.attach('1.3');
        this.debuggerOwned = true;
      }
      await this.shim.installCdpGuards(this.contents);
      await this.shim.install(this.contents);
      await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `window.__sullaFilesSurfaceState.confirmDefault = ${ this.confirmDefault };`);
      await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      this.assertLive();
      this.lastCapturedViewport = undefined;
      this.applyViewport(this.viewport);
      if (this.clipboard.size) await this.syncClipboardToRenderer(Object.fromEntries(this.clipboard));
    })();
    this.preparing = preparing;
    try { await preparing } finally { if (this.preparing === preparing) this.preparing = undefined }
  }

  private terminate(): void {
    if (this.disposed) return;
    this.onTerminated();
  }

  private currentDocumentFile(): FilesSurfaceDocument {
    return this.tabManager.documentFileForAgentFilesSurface(this.id) ?? this.documentFile;
  }

  private async hasEditableFocus(): Promise<boolean> {
    const result = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => {
      const element = document.activeElement;
      if (!element || (element instanceof HTMLInputElement && (element.disabled || element.readOnly))) return false;
      return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element.isContentEditable;
    })()`);
    return result === true;
  }

  private async hasNativePickerFocus(): Promise<boolean> {
    const result = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => {
      const element = document.activeElement;
      return element instanceof HTMLSelectElement || (element instanceof HTMLInputElement && ['color','date','datetime-local','month','time','week','file'].includes(element.type));
    })()`);
    return result === true;
  }

  private async syncClipboardToRenderer(data: Record<string, string>): Promise<void> {
    this.assertLive();
    const serialized = JSON.stringify(data);
    await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => {
      const state = window.__sullaFilesSurfaceState;
      if (!state) throw new Error('Files surface safety shim is not installed');
      state.clipboard = ${ serialized };
    })()`);
  }

  private assertAllowedShortcut(key: string, modifiers: FilesSurfaceModifiers): void {
    if (!(modifiers.meta || modifiers.ctrl || modifiers.alt)) return;
    const hasMetaOrCtrl = Boolean(modifiers.meta || modifiers.ctrl);
    const forbiddenCombination = Boolean(modifiers.meta && modifiers.ctrl);
    const normalized = key.toLowerCase();
    const clipboard = hasMetaOrCtrl && !modifiers.alt && ['c', 'x', 'v'].includes(normalized);
    const editorLetter = hasMetaOrCtrl && !modifiers.alt && ['a', 'b', 'i', 'u', 'k', 'z', 'y', 'e', 's', '7', '8', '/'].includes(normalized);
    const navigation = ['arrowleft', 'arrowright', 'arrowup', 'arrowdown'].includes(normalized)
      && Boolean(modifiers.meta || modifiers.ctrl || modifiers.alt);
    const deletion = normalized === 'backspace' && Boolean(modifiers.meta || modifiers.ctrl || modifiers.alt);
    if (forbiddenCombination || !(clipboard || editorLetter || navigation || deletion)) {
      const prefix = [modifiers.meta ? 'Cmd' : '', modifiers.ctrl ? 'Ctrl' : '', modifiers.alt ? 'Alt' : '', modifiers.shift ? 'Shift' : ''].filter(Boolean).join('+');
      throw new Error(`Refused shortcut ${ prefix ? `${ prefix }+` : '' }${ key } on the hidden Files surface; only editor shortcuts, private clipboard shortcuts, and modified arrows/backspace are allowed`);
    }
  }

  private macEditingCommands(key: string, modifiers: FilesSurfaceModifiers): string[] {
    const normalized = key.toLowerCase();
    if (modifiers.meta && !modifiers.ctrl) {
      if (normalized === 'a' && !modifiers.alt) return ['selectAll'];
      if (normalized === 'z' && !modifiers.alt) return [modifiers.shift ? 'redo' : 'undo'];
      if (normalized === 'arrowleft' && !modifiers.alt) return [modifiers.shift ? 'selectToBeginningOfLine' : 'moveToBeginningOfLine'];
      if (normalized === 'arrowright' && !modifiers.alt) return [modifiers.shift ? 'selectToEndOfLine' : 'moveToEndOfLine'];
      if (normalized === 'backspace' && !modifiers.alt) return ['deleteToBeginningOfLine'];
    }
    if (modifiers.alt && !modifiers.meta && !modifiers.ctrl) {
      if (normalized === 'arrowleft') return [modifiers.shift ? 'selectWordBackward' : 'moveWordLeft'];
      if (normalized === 'arrowright') return [modifiers.shift ? 'selectWordForward' : 'moveWordRight'];
      if (normalized === 'backspace') return ['deleteWordBackward'];
    }
    return [];
  }

  private async resolvePoint(selector?: string, x?: number, y?: number): Promise<InputPoint> {
    if (selector !== undefined) {
      if (x !== undefined || y !== undefined) throw new Error('Use either selector or x/y coordinates, not both');
      if (!selector.trim() || selector.length > 500) throw new Error('selector must be a non-empty CSS selector under 500 characters');
      const expression = JSON.stringify(selector);
      const point = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `(() => {
        const element = document.querySelector(${ expression });
        if (!element) return null;
        element.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return null;
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      if (!point || typeof point !== 'object') throw new Error(`No visible element matched selector: ${ selector }`);
      return point as InputPoint;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Provide a CSS selector or finite x and y coordinates');
    if (x! < 0 || y! < 0 || x! >= this.viewport.width || y! >= this.viewport.height) throw new Error('Coordinates are outside the current Files surface viewport');
    return { x: x!, y: y! };
  }

  private async dispatchKey(rawKey: string, modifiers: FilesSurfaceModifiers): Promise<void> {
    const modified = !!(modifiers.meta || modifiers.ctrl || modifiers.alt);
    const descriptor = this.keyDescriptor(rawKey, modifiers.shift === true, !modified);
    this.assertAllowedShortcut(descriptor.key, modifiers);
    const mask = (modifiers.alt ? 1 : 0) | (modifiers.ctrl ? 2 : 0) | (modifiers.meta ? 4 : 0) | (modifiers.shift ? 8 : 0);
    const base: Record<string, unknown> = {
      key: descriptor.key,
      code: descriptor.code,
      modifiers: mask,
      windowsVirtualKeyCode: descriptor.virtualKey,
      nativeVirtualKeyCode: descriptor.virtualKey,
    };
    const commands = process.platform === 'darwin' ? this.macEditingCommands(descriptor.key, modifiers) : [];
    await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Input.dispatchKeyEvent', {
      type: modified ? 'rawKeyDown' : 'keyDown',
      ...base,
      ...(!modified && descriptor.text ? { text: descriptor.text, unmodifiedText: descriptor.text } : {}),
      ...(commands.length ? { commands } : {}),
    });
    await FilesSurfaceAsyncGuard.sendCommand(this.contents, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  private keyDescriptor(rawKey: string, shifted: boolean, remapSymbols = true): KeyDescriptor {
    const special: Record<string, KeyDescriptor> = {
      enter: { key: 'Enter', code: 'Enter', virtualKey: 13, text: '\r' },
      tab: { key: 'Tab', code: 'Tab', virtualKey: 9 },
      escape: { key: 'Escape', code: 'Escape', virtualKey: 27 },
      backspace: { key: 'Backspace', code: 'Backspace', virtualKey: 8 },
      delete: { key: 'Delete', code: 'Delete', virtualKey: 46 },
      arrowup: { key: 'ArrowUp', code: 'ArrowUp', virtualKey: 38 },
      arrowdown: { key: 'ArrowDown', code: 'ArrowDown', virtualKey: 40 },
      arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', virtualKey: 37 },
      arrowright: { key: 'ArrowRight', code: 'ArrowRight', virtualKey: 39 },
      home: { key: 'Home', code: 'Home', virtualKey: 36 },
      end: { key: 'End', code: 'End', virtualKey: 35 },
      pageup: { key: 'PageUp', code: 'PageUp', virtualKey: 33 },
      pagedown: { key: 'PageDown', code: 'PageDown', virtualKey: 34 },
      space: { key: ' ', code: 'Space', virtualKey: 32, text: ' ' },
    };
    const normalized = rawKey === ' ' ? 'space' : rawKey.trim();
    const key = normalized.toLowerCase() === 'esc' ? 'escape' : normalized.toLowerCase();
    const known = special[key];
    if (known) return known;
    if (normalized.length !== 1) throw new Error(`Unsupported key: ${ normalized }`);
    if (/^[a-zA-Z]$/u.test(normalized)) {
      const upper = normalized.toUpperCase();
      const text = shifted ? upper : normalized;
      return { key: text, code: `Key${ upper }`, virtualKey: upper.codePointAt(0) ?? 0, text };
    }
    const shiftedDigits: Record<string, string> = {
      '1': '!', '2': '@', '3': '#', '4': '$', '5': '%', '6': '^', '7': '&', '8': '*', '9': '(', '0': ')',
    };
    const digitForShiftedSymbol: Record<string, string> = {
      '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
    };
    if (/^[0-9]$/u.test(normalized)) {
      const digit = normalized;
      const text = shifted && remapSymbols ? shiftedDigits[digit] : digit;
      return { key: text, code: `Digit${ digit }`, virtualKey: digit.codePointAt(0) ?? 0, text };
    }
    const shiftedDigit = digitForShiftedSymbol[normalized];
    if (shiftedDigit) return { key: normalized, code: `Digit${ shiftedDigit }`, virtualKey: shiftedDigit.codePointAt(0) ?? 0, text: normalized };

    const punctuation: Record<string, { code: string; virtualKey: number; shifted?: string }> = {
      '-': { code: 'Minus', virtualKey: 189, shifted: '_' }, '_': { code: 'Minus', virtualKey: 189 },
      '=': { code: 'Equal', virtualKey: 187, shifted: '+' }, '+': { code: 'Equal', virtualKey: 187 },
      '[': { code: 'BracketLeft', virtualKey: 219, shifted: '{' }, '{': { code: 'BracketLeft', virtualKey: 219 },
      ']': { code: 'BracketRight', virtualKey: 221, shifted: '}' }, '}': { code: 'BracketRight', virtualKey: 221 },
      '\\': { code: 'Backslash', virtualKey: 220, shifted: '|' }, '|': { code: 'Backslash', virtualKey: 220 },
      ';': { code: 'Semicolon', virtualKey: 186, shifted: ':' }, ':': { code: 'Semicolon', virtualKey: 186 },
      "'": { code: 'Quote', virtualKey: 222, shifted: '"' }, '"': { code: 'Quote', virtualKey: 222 },
      ',': { code: 'Comma', virtualKey: 188, shifted: '<' }, '<': { code: 'Comma', virtualKey: 188 },
      '.': { code: 'Period', virtualKey: 190, shifted: '>' }, '>': { code: 'Period', virtualKey: 190 },
      '/': { code: 'Slash', virtualKey: 191, shifted: '?' }, '?': { code: 'Slash', virtualKey: 191 },
      '`': { code: 'Backquote', virtualKey: 192, shifted: '~' }, '~': { code: 'Backquote', virtualKey: 192 },
    };
    const mapping = punctuation[normalized];
    if (mapping) {
      const text = shifted && remapSymbols && mapping.shifted ? mapping.shifted : normalized;
      return { key: text, code: mapping.code, virtualKey: mapping.virtualKey, text };
    }
    return { key: normalized, code: '', virtualKey: 0, text: normalized };
  }

  private normalizeKey(key: string): string {
    if (typeof key !== 'string' || key.length > 32) throw new Error('key must be a non-empty supported key name');
    if (key === ' ') return 'Space';
    if (!key.trim()) throw new Error('key must be a non-empty supported key name');
    return key.trim();
  }

  private applyViewport(viewport: AgentViewport): void {
    this.viewports.set(this.contents, viewport);
    this.emulation.apply(this.contents, viewport, true);
    this.tabManager.setAgentFilesSurfaceBounds(this.owner, this.id, {
      x: -(viewport.width + 100), y: 0, width: viewport.width, height: viewport.height,
    });
  }

  private resolveDisplayDpr(): number {
    try {
      const scaleFactor = screen?.getDisplayMatching?.(this.owner.getBounds?.())?.scaleFactor;
      return scaleFactor !== undefined && Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    } catch {
      return 1;
    }
  }

  private async waitForLoad(startLoad: () => void): Promise<void> {
    if (this.contents.isDestroyed()) throw new Error('Files surface closed while loading');
    const isTargetUrl = (): boolean => {
      try {
        const parsed = new URL(this.contents.getURL());
        return parsed.protocol === 'app:' && parsed.searchParams.get('tabHost') === '1' && parsed.searchParams.get('tabId') === this.id;
      } catch {
        return false;
      }
    };
    if (!this.contents.isLoading() && isTargetUrl()) return;
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        this.contents.removeListener('did-finish-load', onLoad);
        this.contents.removeListener('did-fail-load', onFailLoad);
        this.contents.removeListener('render-process-gone', onRenderProcessGone);
        this.contents.removeListener('destroyed', onDestroyed);
      };
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const onLoad = (): void => {
        if (isTargetUrl()) finish();
      };
      const onFailLoad = (_event: Electron.Event, errorCode: number, errorDescription: string, _validatedURL: string, isMainFrame: boolean): void => {
        if (!isMainFrame || errorCode === -3) return;
        finish(new Error(`Files editor navigation failed (${ errorCode }): ${ errorDescription }`));
      };
      const onRenderProcessGone = (_event: Electron.Event, details: { reason: string; exitCode: number }): void => {
        finish(new Error(`Files surface renderer exited while loading (${ details.reason }, code ${ details.exitCode })`));
      };
      const onDestroyed = (): void => finish(new Error('Files surface closed while loading'));
      this.contents.on('did-finish-load', onLoad);
      this.contents.on('did-fail-load', onFailLoad);
      this.contents.on('render-process-gone', onRenderProcessGone);
      this.contents.on('destroyed', onDestroyed);
      timer = setTimeout(() => finish(new Error('Timed out loading the Files editor surface')), 30_000);
      (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
      if (!this.contents.isLoading() && isTargetUrl()) {
        finish();
        return;
      }
      try {
        startLoad();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private async waitForEditorReady(): Promise<void> {
    const result = await FilesSurfaceAsyncGuard.executeJavaScript(this.contents, `new Promise(resolve => {
      let settled = false;
      let observer;
      let timer;
      let poll;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(timer);
        observer?.disconnect();
        resolve(result);
      };
      const inspect = () => {
        const documentError = document.querySelector('.document-loading-shell.is-error, .document-editor-shell .editor-error-state');
        const spreadsheetError = document.querySelector('.spreadsheet-error');
        if (documentError || spreadsheetError) {
          finish({ state: 'error', message: (documentError || spreadsheetError).innerText || 'The Files editor could not load this file.' });
          return;
        }
        const spreadsheetShell = document.querySelector('.spreadsheet-editor-shell');
        const spreadsheetReady = Boolean(spreadsheetShell && !document.querySelector('.spreadsheet-loading') && (
          document.querySelector('.spreadsheet-database-overlay') ||
          Array.from(document.querySelectorAll('.spreadsheet-grid canvas')).some(canvas => {
            const rect = canvas.getBoundingClientRect();
            return canvas.width > 0 && canvas.height > 0 && rect.width > 0 && rect.height > 0;
          })
        ));
        const documentReady = document.querySelector('.document-editor-shell .paper-sheet, .document-editor-shell .html-sheet, .document-editor-shell .code-editor-pane');
        if (spreadsheetReady || documentReady) finish({ state: 'ready' });
      };
      observer = new MutationObserver(inspect);
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      timer = setTimeout(() => finish({ state: 'timeout' }), 30000);
      poll = setInterval(inspect, 100);
      inspect();
    })`, 35_000);
    const state = result as { state?: unknown; message?: unknown };
    if (state?.state === 'error') throw new Error(`The real Files editor failed to load: ${ typeof state.message === 'string' ? state.message : 'unknown editor error' }`);
    if (state?.state !== 'ready') throw new Error('Timed out waiting for the real Files document or spreadsheet editor to load');
  }

  private assertLive(): void {
    if (this.disposed || this.contents.isDestroyed() || this.owner.isDestroyed()) throw new Error('Files surface is closed');
  }
}
