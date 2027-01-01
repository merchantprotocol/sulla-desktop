// SPDX-License-Identifier: GPL-2.0-or-later
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { vi } from 'vitest';
import { ICommandService, LifecycleService, LifecycleStages } from '@univerjs/core';
import { IMenuManagerService } from '@univerjs/ui';

import { CsvSpreadsheetCodec } from '../../../../shared/spreadsheet/csv/CsvSpreadsheetCodec';
import { OoxmlSpreadsheetCodec } from '../../../../shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { OoxmlZipPackageFactory } from '../../../../shared/spreadsheet/ooxml/OoxmlZipPackageFactory';
import { ZipPackageReader } from './ZipPackageReader';
import type { SpreadsheetUniverSession } from '../../../../pages/files/spreadsheet/SpreadsheetUniverSession';
import { SpreadsheetUniverSessionFactory } from '../../../../pages/files/spreadsheet/SpreadsheetUniverSessionFactory';
import { SpreadsheetEditorController, type SpreadsheetEditorSnapshot } from '../../../../pages/files/spreadsheet/SpreadsheetEditorController';
import { SpreadsheetCodecRegistry } from '../../../../pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { SpreadsheetFileGateway } from '../../../../pages/files/spreadsheet/io/SpreadsheetFileGateway';
import { SpreadsheetSaveSchedulerFactory } from '../../../../pages/files/spreadsheet/io/SpreadsheetSaveSchedulerFactory';
import type {
  SpreadsheetFileChange, SpreadsheetFileIoPort, SpreadsheetFileRead, SpreadsheetFileRef, SpreadsheetFileSaveResult, SpreadsheetFileWatchHandle,
} from '../../../../pages/files/spreadsheet/io/SpreadsheetFileGateway';
import type { SpreadsheetDocument } from '../../../../shared/spreadsheet/SpreadsheetContracts';

/**
 * jsdom has no canvas. Univer draws the grid on a canvas but keeps selection, editing, commands
 * and undo in its own model, so a drawing context that accepts every call is enough to drive it.
 */
export class JsdomGridEnvironment {
  install(): void {
    const measure = (text = '') => ({ width: 7 * String(text).length, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2, fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 7 });
    const context = (canvas: HTMLCanvasElement) => new Proxy({ canvas } as Record<PropertyKey, unknown>, {
      get: (target, key) => {
        if (key in target) return target[key];
        if (key === 'measureText') return measure;
        if (key === 'getImageData') return () => ({ data: new Uint8ClampedArray(4) });
        if (key === 'createLinearGradient' || key === 'createRadialGradient' || key === 'createPattern') return () => ({ addColorStop: () => undefined });
        if (key === 'getTransform') return () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
        if (key === 'getLineDash') return () => [];

        return () => undefined;
      },
      set: (target, key, value) => {
        target[key] = value;

        return true;
      },
    });

    (HTMLCanvasElement.prototype as unknown as { getContext: unknown }).getContext = function(this: HTMLCanvasElement) {
      return context(this);
    };
    const globals = globalThis as Record<string, unknown>;

    globals.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
    globals.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
    globals.DOMMatrix ??= class { a = 1; b = 0; c = 0; d = 1; e = 0; f = 0; };
    const media = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, media: '' });

    window.matchMedia = media as unknown as typeof window.matchMedia;
    globals.matchMedia = media;
    window.confirm = () => true;
  }
}

/** The Files hop of the grid (Desktop IPC) as an in-memory store with versions and CAS refusals. */
export class InMemoryGridFilesPort implements SpreadsheetFileIoPort {
  readonly saves: { bytes: Uint8Array; baseVersion: string; message?: string }[] = [];
  private versions: { id: string; bytes: Uint8Array }[];

  constructor(readonly name: string, bytes: Uint8Array, readonly mime = '') {
    this.versions = [{ id: 'v1', bytes: new Uint8Array(bytes) }];
  }

  get currentBytes(): Uint8Array {
    return this.versions.at(-1)!.bytes;
  }

  async read(_fileRef: SpreadsheetFileRef): Promise<SpreadsheetFileRead> {
    const current = this.versions.at(-1)!;

    return { bytes: new Uint8Array(current.bytes), version: current.id, name: this.name, size: current.bytes.byteLength, mime: this.mime };
  }

  async save(_fileRef: SpreadsheetFileRef, bytes: Uint8Array, baseVersion: string, message?: string): Promise<SpreadsheetFileSaveResult> {
    const current = this.versions.at(-1)!;

    if (baseVersion !== current.id) return { conflict: { currentVersion: current.id } };
    const version = { id: `v${ this.versions.length + 1 }`, bytes: new Uint8Array(bytes) };

    this.versions.push(version);
    this.saves.push({ bytes: version.bytes, baseVersion, message });

    return { version: version.id };
  }

  watch(_fileRef: SpreadsheetFileRef, _baseVersion: string, _onChange: (change: SpreadsheetFileChange) => void): SpreadsheetFileWatchHandle {
    return { ready: Promise.resolve(), dispose: () => undefined };
  }
}

/** Holder the spec's vi.mock factory reads, so the mounted shell talks to the current port. */
export class GridPortHolder {
  port: SpreadsheetFileIoPort | undefined;
}

/** The real session factory, recording each grid it builds (the controller rebuilds after structure edits). */
class RecordingSessionFactory extends SpreadsheetUniverSessionFactory {
  constructor(private readonly sessions: SpreadsheetUniverSession[]) {
    super();
  }

  override create(...args: Parameters<SpreadsheetUniverSessionFactory['create']>): SpreadsheetUniverSession {
    const session = super.create(...args);

    this.sessions.push(session);

    return session;
  }
}

type Bounds = { startRow: number; startColumn: number; endRow: number; endColumn: number };
type UniverRange = { getRange(): Bounds; activate?(): unknown; getValue(): unknown; getDisplayValue(): string };
type UniverSheet = { getRange(row: number, col: number, rows?: number, cols?: number): UniverRange; getSheetId(): string; getColumnWidth(col: number): number };
type UniverWorkbook = { getActiveSheet(): UniverSheet; getActiveRange(): UniverRange | null; getActiveCell(): UniverRange | null };

/**
 * Mounts the real SpreadsheetEditorShell (controller, Univer session, codecs, save scheduler) in
 * jsdom over an in-memory Files port, and drives it with DOM keyboard events the way a user does.
 */
/**
 * @univerjs/ui reaches LifecycleStages.Steady only after a fixed 3 s timer (STEADY_TIMEOUT) that
 * waits for lazy plugin work. Waiting it out on every mount made the grid spec too slow for the CI
 * shard budget. While a grid mounts, a timer of exactly that length fires on the next tick instead;
 * every other timer keeps its real delay, and the patch is removed as soon as the grid is steady.
 */
class UniverSteadyTimerShortcut {
  private static readonly steadyTimeoutMs = 3000;

  install(): () => void {
    const original = window.setTimeout;
    const patched = ((handler: TimerHandler, timeout?: number, ...rest: unknown[]) =>
      original(handler, timeout === UniverSteadyTimerShortcut.steadyTimeoutMs ? 0 : timeout, ...rest)) as typeof window.setTimeout;

    window.setTimeout = patched;

    return () => {
      if (window.setTimeout === patched) window.setTimeout = original;
    };
  }
}

export class SpreadsheetGridHarness {
  readonly sessions: SpreadsheetUniverSession[] = [];
  wrapper: VueWrapper | undefined;

  constructor(readonly port: InMemoryGridFilesPort, private readonly holder: GridPortHolder) {}

  static csv(text: string, holder: GridPortHolder, name = 'grid.csv'): SpreadsheetGridHarness {
    return new SpreadsheetGridHarness(new InMemoryGridFilesPort(name, new TextEncoder().encode(text), 'text/csv'), holder);
  }

  static xlsx(holder: GridPortHolder, rows: (string | number)[][], name = 'grid.xlsx'): SpreadsheetGridHarness {
    const codec = new OoxmlSpreadsheetCodec();
    const opened = codec.open(SpreadsheetGridHarness.styledWorkbook(codec), name);

    if (!opened.ok) throw new Error(opened.refusal.message);
    const sheetId = opened.document.sheets[0].id;
    const blocked = opened.document.apply(rows.flatMap((row, r) => row.map((value, c) => ({
      op: 'set-cell' as const, sheetId, address: { row: r, col: c }, input: String(value),
    }))));

    if (blocked.length) throw new Error(blocked.map(item => item.reason).join('; '));
    const saved = opened.document.save();

    if (!saved.ok) throw new Error('could not build the xlsx fixture');

    return new SpreadsheetGridHarness(new InMemoryGridFilesPort(name, saved.bytes), holder);
  }

  controller: SpreadsheetEditorController | undefined;
  snapshot: SpreadsheetEditorSnapshot | undefined;
  private host: HTMLElement | undefined;

  /**
   * Opens the file in the real SpreadsheetEditorController on a grid host in the page, exactly as
   * SpreadsheetEditorShell.vue does (same gateway, codecs, Univer session factory, save scheduler).
   */
  /**
   * An Excel-style empty workbook: the codec's new-file package plus the minimal styles part Excel and
   * Numbers always write, so formatting can be saved (the bare codec package has none; see the
   * spreadsheet_create formatting test).
   */
  static styledWorkbook(codec: OoxmlSpreadsheetCodec): Uint8Array {
    const parts = new Map<string, Uint8Array>([...new ZipPackageReader().read(Buffer.from(codec.create('xlsx')))].map(([part, content]) => [part, new Uint8Array(content)]));
    const text = (part: string) => new TextDecoder().decode(parts.get(part));
    const put = (part: string, xml: string) => parts.set(part, new TextEncoder().encode(xml));

    put('xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
    put('[Content_Types].xml', text('[Content_Types].xml').replace('</Types>', '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'));
    put('xl/_rels/workbook.xml.rels', text('xl/_rels/workbook.xml.rels').replace('</Relationships>', '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'));

    return new OoxmlZipPackageFactory().create(parts);
  }

  async mount(): Promise<this> {
    this.holder.port = this.port;
    this.host = document.createElement('div');
    this.host.className = 'spreadsheet-grid';
    document.body.appendChild(this.host);
    this.controller = new SpreadsheetEditorController(
      { fileId: 'file-grid', collectionId: 'collection-1', path: `Sheets/${ this.port.name }` } as never,
      new SpreadsheetFileGateway(this.port),
      new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]),
      new RecordingSessionFactory(this.sessions),
      new SpreadsheetSaveSchedulerFactory(),
      snapshot => { this.snapshot = snapshot; },
    );
    const restoreTimers = new UniverSteadyTimerShortcut().install();

    try {
      await this.controller.open(this.host);
      await this.settle();
      if (!this.sessions.length) throw new Error(`grid did not open: ${ this.snapshot?.error }`);
      await this.untilSteady();
    } finally {
      restoreTimers();
    }
    await this.primeEditor();

    return this;
  }

  /** Mounts the whole SpreadsheetEditorShell.vue (toolbar, window shortcuts) over the same port. */
  async mountShell(): Promise<this> {
    this.holder.port = this.port;
    const sessions = this.sessions;
    const create = SpreadsheetUniverSessionFactory.prototype.create;

    vi.spyOn(SpreadsheetUniverSessionFactory.prototype, 'create').mockImplementation(function(this: SpreadsheetUniverSessionFactory, ...args) {
      const session = create.apply(this, args);

      sessions.push(session);

      return session;
    });
    const { default: Shell } = await import('../../../../pages/files/spreadsheet/SpreadsheetEditorShell.vue');

    const restoreTimers = new UniverSteadyTimerShortcut().install();

    try {
      this.wrapper = mount(Shell, {
        attachTo: document.body,
        props:    { tabId: 'tab-grid', documentFile: { fileId: 'file-grid', collectionId: 'collection-1', path: `Sheets/${ this.port.name }` } },
      });
      await this.settle();
      if (!this.sessions.length) throw new Error(`grid did not open: ${ this.wrapper.text() }`);
      await this.untilSteady();
    } finally {
      restoreTimers();
    }

    return this;
  }

  /**
   * In jsdom, Univer moves its hidden cell editor into the grid only after the first key reaches the
   * grid (in a browser the first click does this). One F2 (and an Esc if it opened an edit) does that
   * without changing any cell; specs assert no save happened.
   */
  /** Waits until Univer has finished its start-up stages, so its input handlers are attached. */
  private async untilSteady(): Promise<void> {
    const lifecycle = this.service<{ stage: number }>(LifecycleService);

    for (let tries = 0; tries < 100 && lifecycle.stage < LifecycleStages.Steady; tries++) await this.settle(50);
    await this.settle(150);
  }

  private async primeEditor(): Promise<void> {
    await this.select(0, 0);
    await this.press('F2', {}, this.container);
    await this.press('Escape', {}, document.activeElement ?? document.body);
  }

  get session(): SpreadsheetUniverSession {
    return this.sessions.at(-1)!;
  }

  /** The Univer workbook behind the live grid, used to place the selection and read what is shown. */
  get workbook(): UniverWorkbook {
    return (this.session as unknown as { workbook: UniverWorkbook }).workbook;
  }

  get univerAPI(): { getActiveWorkbook(): { isCellEditing?(): boolean } | null } {
    return (this.session as unknown as { univerAPI: { getActiveWorkbook(): { isCellEditing?(): boolean } | null } }).univerAPI;
  }

  get container(): HTMLElement {
    return (this.session as unknown as { container: HTMLElement }).container;
  }

  private service<T>(identifier: unknown): T {
    return (this.session as unknown as { univer: { __getInjector(): { get(id: unknown): T } } }).univer.__getInjector().get(identifier);
  }

  /** Runs a Univer command the way a menu item or header gesture does (menu items execute their id). */
  async command(id: string, params?: object): Promise<boolean> {
    const result = await this.service<{ executeCommand(id: string, params?: object): Promise<boolean> }>(ICommandService).executeCommand(id, params);

    await this.settle(80);

    return result;
  }

  /** Every item id in a Univer context menu (e.g. 'contextMenu.mainArea' = right-click on a cell). */
  contextMenuIds(position: string): string[] {
    type Node = { key: string; item?: { id?: string }; children?: Node[] };
    const walk = (nodes: Node[]): string[] => nodes.flatMap(node => [node.item?.id ?? node.key, ...walk(node.children ?? [])]);

    return walk(this.service<{ getMenuByPositionKey(key: string): Node[] }>(IMenuManagerService).getMenuByPositionKey(position));
  }

  get editorController(): SpreadsheetEditorController {
    if (!this.controller) throw new Error('mounted as the shell; use the Shell UI');

    return this.controller;
  }

  /** The byte-preserving document the grid edits, i.e. what will be saved to Files. */
  get document(): SpreadsheetDocument {
    return (this.session as unknown as { document: SpreadsheetDocument }).document;
  }

  get sheetId(): string {
    return this.workbook.getActiveSheet().getSheetId();
  }

  get shellError(): string {
    return this.wrapper?.find('[role="alert"]').exists() ? this.wrapper.find('[role="alert"]').text() : '';
  }

  async select(row: number, col: number, rows = 1, cols = 1): Promise<void> {
    this.workbook.getActiveSheet().getRange(row, col, rows, cols).activate?.();
    await this.settle(20);
  }

  selection(): Bounds {
    const bounds = (this.workbook.getActiveRange() ?? this.workbook.getActiveCell())!.getRange();

    return { startRow: bounds.startRow, startColumn: bounds.startColumn, endRow: bounds.endRow, endColumn: bounds.endColumn };
  }

  editing(): boolean {
    return Boolean(this.univerAPI.getActiveWorkbook()?.isCellEditing?.());
  }

  shown(row: number, col: number): string {
    return this.workbook.getActiveSheet().getRange(row, col).getDisplayValue();
  }

  /** What the document (and so the saved file) holds for a cell, as text. */
  stored(row: number, col: number): string {
    const value = this.document.readCell(this.sheetId, { row, col }).value;

    if (value.kind === 'empty') return '';
    if (value.kind === 'text') return value.text;
    if (value.kind === 'number') return value.raw ?? String(value.value);
    if (value.kind === 'date') return value.raw ?? String(value.serial);
    if (value.kind === 'boolean') return String(value.value);

    return value.code;
  }

  formula(row: number, col: number): string | undefined {
    return this.document.readCell(this.sheetId, { row, col }).formula;
  }

  /**
   * Where a key press lands. While a cell is being edited, keys go to Univer's focused cell editor
   * (a contenteditable it appends to <body>); otherwise they go to the grid, as after a cell click.
   */
  get keyTarget(): HTMLElement {
    const active = document.activeElement;

    if (this.editing() && active instanceof HTMLElement && active.getAttribute('data-u-comp') === 'editor') return active;

    return this.container;
  }

  get cellEditor(): HTMLElement {
    return this.editorById('__editor___INTERNAL_EDITOR__DOCS_NORMAL');
  }

  get formulaBarEditor(): HTMLElement {
    return this.editorById('__editor___INTERNAL_EDITOR__DOCS_FORMULA_BAR');
  }

  private editorById(id: string): HTMLElement {
    const editor = document.getElementById(id);

    if (!editor) throw new Error(`Univer editor ${ id } is not mounted`);

    return editor;
  }

  async press(key: string, modifiers: { shift?: boolean; meta?: boolean; ctrl?: boolean; alt?: boolean } = {}, target: EventTarget = this.keyTarget): Promise<KeyboardEvent> {
    const keyCodes: Record<string, number> = {
      ArrowDown: 40, ArrowUp: 38, ArrowRight: 39, ArrowLeft: 37, Enter: 13, Tab: 9, Escape: 27, Delete: 46, Backspace: 8, F2: 113, Home: 36, End: 35,
    };
    const keyCode = keyCodes[key] ?? key.toUpperCase().charCodeAt(0);
    const code = key.length === 1 ? (/\d/u.test(key) ? `Digit${ key }` : `Key${ key.toUpperCase() }`) : key;
    const event = new KeyboardEvent('keydown', {
      key, code, keyCode, which: keyCode, bubbles: true, cancelable: true,
      shiftKey: !!modifiers.shift, metaKey: !!modifiers.meta, ctrlKey: !!modifiers.ctrl, altKey: !!modifiers.alt,
    } as KeyboardEventInit);

    target.dispatchEvent(event);
    await this.settle(40);

    return event;
  }

  /**
   * Types text into the selected cell like a user: the keystroke lands in Univer's focused cell
   * editor, which opens the in-cell edit with that text (replacing the old content).
   */
  async type(text: string): Promise<void> {
    const appending = this.editing();
    const editor = appending ? this.keyTarget : this.cellEditor;

    editor.focus();
    await this.press(text[0], {}, editor);
    editor.textContent = appending ? `${ editor.textContent ?? '' }${ text }` : text;
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    await this.settle(40);
  }

  /**
   * Cmd-Z / Shift-Cmd-Z. SpreadsheetEditorShell.vue handles these on a window keydown listener and
   * calls controller.undo()/redo(); with the shell mounted the real key event is sent, otherwise
   * the same controller call is made (the shell mapping itself is covered by its own test).
   */
  /** Where focus sits while a user works the grid: Univer's hidden cell editor (it bubbles to window). */
  focusedGrid(): HTMLElement {
    const editor = this.cellEditor;

    editor.focus();

    return editor;
  }

  async undo(): Promise<void> {
    if (this.wrapper) await this.press('z', { meta: true }, this.focusedGrid());
    else this.editorController.undo();
    await this.settle(60);
  }

  async redo(): Promise<void> {
    if (this.wrapper) await this.press('z', { meta: true, shift: true }, this.focusedGrid());
    else this.editorController.redo();
    await this.settle(60);
  }

  async settle(ms = 120): Promise<void> {
    await flushPromises();
    await new Promise(resolve => setTimeout(resolve, ms));
    await flushPromises();
  }

  /** Flushes pending saves, then reopens the newest saved bytes with the real codec. */
  async reopened(): Promise<SpreadsheetDocument> {
    if (this.wrapper) await this.wrapper.find('button.spreadsheet-save-button').trigger('click');
    else await this.editorController.saveNow();
    await this.settle(200);
    const codec = this.port.name.toLowerCase().endsWith('.csv') ? new CsvSpreadsheetCodec() : new OoxmlSpreadsheetCodec();
    const opened = codec.open(new Uint8Array(this.port.currentBytes), this.port.name);

    if (!opened.ok) throw new Error(opened.refusal.message);

    return opened.document;
  }

  /** Disposes Univer before Vue removes its host, the order the tab close guard reaches in the app. */
  async unmount(): Promise<void> {
    for (const session of this.sessions) session.dispose();
    await this.settle(20);
    this.wrapper?.unmount();
    this.controller?.dispose();
    this.host?.remove();
    await this.settle(20);
    vi.restoreAllMocks();
    for (const editor of [...document.querySelectorAll('[id^="univer-doc-selection-container-"]')]) editor.remove();
  }
}
