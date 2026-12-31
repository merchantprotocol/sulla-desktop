// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { BrowserWindow, WebContents } from 'electron';

import { AgentScreenshotCapture } from '@pkg/main/browserTabs/AgentScreenshotCapture';
import { AgentViewportPolicy, type AgentViewport } from '@pkg/main/browserTabs/AgentViewportPolicy';
import { ParkedViewportEmulation } from '@pkg/main/browserTabs/ParkedViewportEmulation';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

export interface FilesSurfaceModifiers {
  shift?: boolean;
  meta?:  boolean;
  ctrl?:  boolean;
  alt?:   boolean;
}

interface InputPoint { x: number; y: number }
interface KeyDescriptor { key: string; code: string; virtualKey: number; text?: string }

/** One isolated, owner-bound renderer plus its private input and clipboard state. */
export class FilesSurfaceSession {
  private readonly clipboard = new Map<string, string>();
  private debuggerOwned = false;
  private disposed = false;

  constructor(
    readonly id: string,
    readonly callerId: string,
    readonly fileId: string,
    readonly filePath: string,
    readonly collectionId: string,
    private readonly owner: BrowserWindow,
    private readonly contents: WebContents,
    private readonly tabManager: InternalTabViewManager,
    private readonly viewports: AgentViewportPolicy,
    private readonly emulation: ParkedViewportEmulation,
    private readonly screenshots: AgentScreenshotCapture,
    private viewport: AgentViewport,
    private readonly onDisposed: () => void,
  ) {
    this.contents.once('destroyed', () => {
      this.disposed = true;
      this.onDisposed();
    });
  }

  async initialize(): Promise<void> {
    await this.waitForLoad();
    await this.waitForEditorReady();
    this.assertLive();
    const debuggerSession = this.contents.debugger;
    if (!debuggerSession.isAttached()) {
      debuggerSession.attach('1.3');
      this.debuggerOwned = true;
    }
    await debuggerSession.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    this.applyViewport(this.viewport);
  }

  get currentViewport(): AgentViewport { return { ...this.viewport } }

  async read(): Promise<Record<string, unknown>> {
    this.assertLive();
    const page = await this.contents.executeJavaScript(`(() => {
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
  }

  async click(selector?: string, x?: number, y?: number): Promise<{ x: number; y: number; selector?: string }> {
    this.assertLive();
    const point = await this.resolvePoint(selector, x, y);
    await this.contents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await this.contents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
    await this.contents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
    return { ...point, ...(selector ? { selector } : {}) };
  }

  async hover(selector?: string, x?: number, y?: number): Promise<{ x: number; y: number; selector?: string }> {
    this.assertLive();
    const point = await this.resolvePoint(selector, x, y);
    await this.contents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    return { ...point, ...(selector ? { selector } : {}) };
  }

  async type(text: string): Promise<{ characters: number }> {
    this.assertLive();
    if (typeof text !== 'string' || text.length > 100_000) throw new Error('text must be a string no longer than 100,000 characters');
    const lines = text.replace(/\r\n?/gu, '\n').split('\n');
    for (let index = 0; index < lines.length; index++) {
      if (lines[index]) await this.contents.debugger.sendCommand('Input.insertText', { text: lines[index] });
      if (index < lines.length - 1) await this.dispatchKey('Enter', {});
    }
    return { characters: text.length };
  }

  async press(key: string, modifiers: FilesSurfaceModifiers = {}): Promise<Record<string, unknown>> {
    this.assertLive();
    const normalized = this.normalizeKey(key);
    const shortcut = normalized.toLowerCase();
    if ((modifiers.meta || modifiers.ctrl) && !modifiers.alt && ['c', 'x', 'v'].includes(shortcut)) {
      if (shortcut === 'c') return this.copy();
      if (shortcut === 'x') return this.cut();
      return this.paste();
    }
    await this.dispatchKey(normalized, modifiers);
    return { pressed: normalized, modifiers: { ...modifiers } };
  }

  async copy(): Promise<Record<string, unknown>> { return this.dispatchClipboard('copy'); }
  async cut(): Promise<Record<string, unknown>> { return this.dispatchClipboard('cut'); }

  async paste(): Promise<Record<string, unknown>> {
    this.assertLive();
    const data = Object.fromEntries(this.clipboard);
    const serialized = JSON.stringify(data);
    const result = await this.contents.executeJavaScript(`(() => {
      const target = document.activeElement || document.body;
      const transfer = new DataTransfer();
      const values = ${ serialized };
      for (const [type, value] of Object.entries(values)) transfer.setData(type, value);
      const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true, composed: true });
      target.dispatchEvent(event);
      return { defaultPrevented: event.defaultPrevented, target: target.tagName.toLowerCase(), types: Array.from(transfer.types) };
    })()`);
    return { pasted: true, ...(result as Record<string, unknown>) };
  }

  clipboardSet(data: Record<string, string>): { types: string[] } {
    this.assertLive();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('data must map clipboard MIME types to strings');
    this.clipboard.clear();
    for (const [type, value] of Object.entries(data)) {
      if (!type.trim() || type.length > 200 || typeof value !== 'string') throw new Error('clipboard data must use non-empty MIME types and string values');
      this.clipboard.set(type, value);
    }
    return { types: [...this.clipboard.keys()] };
  }

  clipboardGet(): Record<string, string> {
    this.assertLive();
    return Object.fromEntries(this.clipboard);
  }

  setViewport(viewport: AgentViewport): AgentViewport {
    this.assertLive();
    this.viewport = this.viewports.validate(viewport);
    this.applyViewport(this.viewport);
    return { ...this.viewport };
  }

  async screenshot(outputPath?: string): Promise<{ path: string; width: number; height: number; bytes: number }> {
    this.assertLive();
    const capture = await this.screenshots.capture(this.contents, once => {
      const viewport = this.viewports.resolve(this.contents, once);
      this.viewport = viewport;
      this.applyViewport(viewport);
      return {
        parkedViewport: viewport,
        resized: true,
        displayDpr: 1,
        assertCurrent: () => this.assertLive(),
        release: () => undefined,
      };
    }, { format: 'png' });
    this.assertLive();
    const target = outputPath?.trim()
      ? path.resolve(outputPath)
      : path.join(tmpdir(), `sulla-files-surface-${ this.id }-${ Date.now() }.png`);
    const image = Buffer.from(capture.base64, 'base64');
    await writeFile(target, image);
    return { path: target, width: capture.metadata.viewport.width, height: capture.metadata.viewport.height, bytes: image.byteLength };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clipboard.clear();
    try { this.emulation.clear(this.contents); } catch { /* renderer teardown may have raced viewport cleanup */ }
    if (this.debuggerOwned && !this.contents.isDestroyed() && this.contents.debugger.isAttached()) {
      try { this.contents.debugger.detach(); } catch { /* renderer teardown may already have detached it */ }
    }
  }

  private async dispatchClipboard(kind: 'copy' | 'cut'): Promise<Record<string, unknown>> {
    this.assertLive();
    const type = JSON.stringify(kind);
    const result = await this.contents.executeJavaScript(`(() => {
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
    return { [kind === 'copy' ? 'copied' : 'cut']: true, ...(result as Record<string, unknown>) };
  }

  private async resolvePoint(selector?: string, x?: number, y?: number): Promise<InputPoint> {
    if (selector !== undefined) {
      if (x !== undefined || y !== undefined) throw new Error('Use either selector or x/y coordinates, not both');
      if (!selector.trim() || selector.length > 500) throw new Error('selector must be a non-empty CSS selector under 500 characters');
      const expression = JSON.stringify(selector);
      const point = await this.contents.executeJavaScript(`(() => {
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
    const descriptor = this.keyDescriptor(rawKey, modifiers.shift === true);
    const mask = (modifiers.alt ? 1 : 0) | (modifiers.ctrl ? 2 : 0) | (modifiers.meta ? 4 : 0) | (modifiers.shift ? 8 : 0);
    const base = {
      key: descriptor.key,
      code: descriptor.code,
      modifiers: mask,
      windowsVirtualKeyCode: descriptor.virtualKey,
      nativeVirtualKeyCode: descriptor.virtualKey,
    };
    await this.contents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    if (descriptor.text && !modifiers.alt && !modifiers.ctrl && !modifiers.meta) {
      await this.contents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'char', ...base, text: descriptor.text, unmodifiedText: descriptor.text });
    }
    await this.contents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  private keyDescriptor(rawKey: string, shifted: boolean): KeyDescriptor {
    const special: Record<string, KeyDescriptor> = {
      enter: { key: 'Enter', code: 'Enter', virtualKey: 13 },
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
    const normalized = rawKey.trim();
    const key = normalized.toLowerCase() === 'esc' ? 'escape' : normalized.toLowerCase();
    const known = special[key];
    if (known) return known;
    if (normalized.length !== 1) throw new Error(`Unsupported key: ${ normalized }`);
    const text = shifted ? normalized.toLocaleUpperCase() : normalized;
    const code = /^[a-z]$/iu.test(normalized) ? `Key${ normalized.toLocaleUpperCase() }`
      : /^\d$/u.test(normalized) ? `Digit${ normalized }` : '';
    return { key: text, code, virtualKey: text.toUpperCase().codePointAt(0) ?? 0, text };
  }

  private normalizeKey(key: string): string {
    if (typeof key !== 'string' || !key.trim() || key.length > 32) throw new Error('key must be a non-empty supported key name');
    return key.trim();
  }

  private applyViewport(viewport: AgentViewport): void {
    this.viewports.set(this.contents, viewport);
    this.emulation.apply(this.contents, viewport, true);
    this.tabManager.setBounds(this.owner, this.id, {
      x: -(viewport.width + 100), y: 0, width: viewport.width, height: viewport.height,
    });
  }

  private async waitForLoad(): Promise<void> {
    if (this.contents.isDestroyed()) throw new Error('Files surface closed while loading');
    if (!this.contents.isLoading() && this.contents.getURL()) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.contents.removeListener('did-finish-load', onLoad);
        this.contents.removeListener('destroyed', onDestroyed);
      };
      const onLoad = () => { cleanup(); resolve(); };
      const onDestroyed = () => { cleanup(); reject(new Error('Files surface closed while loading')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out loading the Files editor surface')); }, 30_000);
      this.contents.once('did-finish-load', onLoad);
      this.contents.once('destroyed', onDestroyed);
    });
  }

  private async waitForEditorReady(): Promise<void> {
    const result = await this.contents.executeJavaScript(`new Promise(resolve => {
      const inspect = () => {
        const documentError = document.querySelector('.document-loading-shell.is-error, .document-editor-shell .editor-error-state');
        const spreadsheetError = document.querySelector('.spreadsheet-error');
        if (documentError || spreadsheetError) {
          finish({ state: 'error', message: (documentError || spreadsheetError).innerText || 'The Files editor could not load this file.' });
          return;
        }
        const spreadsheetReady = document.querySelector('.spreadsheet-editor-shell') && !document.querySelector('.spreadsheet-loading');
        const documentReady = document.querySelector('.document-editor-shell .paper-sheet, .document-editor-shell .html-sheet');
        if (spreadsheetReady || documentReady) finish({ state: 'ready' });
      };
      let settled = false;
      const observer = new MutationObserver(inspect);
      const timer = setTimeout(() => finish({ state: 'timeout' }), 30000);
      const finish = result => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        resolve(result);
      };
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      inspect();
    })`);
    const state = result as { state?: unknown; message?: unknown };
    if (state?.state === 'error') throw new Error(`The real Files editor failed to load: ${ typeof state.message === 'string' ? state.message : 'unknown editor error' }`);
    if (state?.state !== 'ready') throw new Error('Timed out waiting for the real Files document or spreadsheet editor to load');
  }

  private assertLive(): void {
    if (this.disposed || this.contents.isDestroyed() || this.owner.isDestroyed()) throw new Error('Files surface is closed');
  }
}
