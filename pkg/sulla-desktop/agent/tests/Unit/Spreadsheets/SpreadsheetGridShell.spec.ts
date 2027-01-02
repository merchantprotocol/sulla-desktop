// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
/**
 * Story B16 / UX-EXPECTATIONS S4 (Jonathon, 2026-12-31): Cmd-Z / Shift-Cmd-Z undo and redo every grid
 * action, and Cmd-S saves. These shortcuts belong to SpreadsheetEditorShell.vue (a window keydown
 * listener), so here the whole Shell is mounted in jsdom with its real controller, Univer grid,
 * codecs and save scheduler. Only the Desktop Files IPC port is in memory.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { GridPortHolder, JsdomGridEnvironment, SpreadsheetGridHarness } from '../../Support/Spreadsheets/SpreadsheetGridHarness';

const ipcInvoke = vi.hoisted(() => vi.fn(async(channel?: string): Promise<unknown> => {
  if (channel === 'files-ui:native-runtime') return { state: 'disabled', ready: false, generation: 0 };
  if (channel === 'sulla-cloud:get-status') return { signedIn: false };
  return undefined;
}));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: ipcInvoke,
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn(),
  },
}));

const holder = vi.hoisted(() => ({ port: undefined as unknown }));

vi.mock('../../../../pages/files/spreadsheet/io/DesktopSpreadsheetFileIoPort', () => ({
  DesktopSpreadsheetFileIoPort: class {
    read(...args: unknown[]) { return (holder.port as { read: (...a: unknown[]) => unknown }).read(...args); }
    save(...args: unknown[]) { return (holder.port as { save: (...a: unknown[]) => unknown }).save(...args); }
    watch(...args: unknown[]) { return (holder.port as { watch: (...a: unknown[]) => unknown }).watch(...args); }
  },
}));
vi.mock('@pkg/composables/useBrowserTabs', () => ({
  openWorkspaceTab: vi.fn(),
  registerBrowserTabCloseGuard: () => () => undefined,
}));
vi.mock('@pkg/composables/useTheme', () => ({ useTheme: () => ({ isDark: ref(false) }) }));

const ports = holder as unknown as GridPortHolder;
let grid: SpreadsheetGridHarness | undefined;

beforeAll(() => new JsdomGridEnvironment().install());
afterEach(async() => {
  await grid?.unmount();
  grid = undefined;
});

/** Changes a cell the way a committed grid edit does: through Univer's own range value command. */
async function editCell(g: SpreadsheetGridHarness, row: number, col: number, value: string): Promise<void> {
  (g.workbook.getActiveSheet().getRange(row, col) as unknown as { setValue(value: string): unknown }).setValue(value);
  await g.settle(80);
}

describe('S4 · Shell shortcuts: Cmd-Z, Shift-Cmd-Z, Ctrl-Y, Cmd-S (whole Shell mounted)', () => {
  it('with focus outside the grid (e.g. after a toolbar click), Cmd-Z undoes and Shift-Cmd-Z redoes the document edit', async() => {
    const g = grid = await SpreadsheetGridHarness.csv('a,b\n1,2\n', ports).mountShell();

    await editCell(g, 1, 0, '99');
    (document.activeElement as HTMLElement | null)?.blur();
    await g.press('z', { meta: true }, document.body);
    expect(g.stored(1, 0)).toBe('1');
    await g.press('z', { meta: true, shift: true }, document.body);
    expect(g.stored(1, 0)).toBe('99');
  });

  // risk: data loss — the keyboard undo must reach the saved document, not only the screen. While a
  // user works the grid, focus sits on Univer's hidden cell editor inside the shell, so this is the
  // everyday case.
  it('with focus in the grid, Cmd-Z undoes a cell edit in the document and Shift-Cmd-Z redoes it', async() => {
    const g = grid = await SpreadsheetGridHarness.csv('a,b\n1,2\n', ports).mountShell();

    await editCell(g, 1, 0, '99');
    expect(g.stored(1, 0)).toBe('99');
    await g.undo();
    expect(g.stored(1, 0)).toBe('1');
    await g.redo();
    expect(g.stored(1, 0)).toBe('99');
  });

  it('with focus in the grid, Ctrl-Y also redoes', async() => {
    const g = grid = await SpreadsheetGridHarness.csv('a,b\n1,2\n', ports).mountShell();

    await editCell(g, 1, 1, '7');
    await g.undo();
    expect(g.stored(1, 1)).toBe('2');
    await g.press('y', { ctrl: true }, g.focusedGrid());
    await g.settle(60);
    expect(g.stored(1, 1)).toBe('7');
  });

  // risk: irreversible write — Cmd-S must flush the edit to Files as a new version
  it('with focus in the grid, Cmd-S saves the pending edit to Files as a new version', async() => {
    const g = grid = await SpreadsheetGridHarness.csv('a,b\n1,2\n', ports).mountShell();

    await editCell(g, 1, 0, '5');
    await g.press('s', { meta: true }, g.focusedGrid());
    await g.settle(300);

    expect(g.port.saves.length).toBeGreaterThanOrEqual(1);
    expect(new TextDecoder().decode(g.port.currentBytes)).toContain('5,2');
  });

  // Story: Jonathon can use column filters on a plain sheet, and filter arrows stay aligned after the menu-controlled toolbar changes grid geometry.
  // Asked: 2027-01-01 · Source: Epic E frozen feature brief (E1, E2, E4), approved card 03f99a24.
  // Catches: filters becoming unreachable behind the new Document Menu Bar or the overlay retaining its old top after the formatting toolbar is revealed.
  it('remeasures the filter overlay after the sheet canvas moves', async() => {
    type Observer = { trigger:() => void; disconnect:() => void };
    const observers: Observer[] = [];
    class TestResizeObserver {
      constructor(private readonly callback:ResizeObserverCallback) { observers.push(this); }
      observe():void {}
      unobserve():void {}
      disconnect():void {}
      trigger():void { this.callback([], this as unknown as ResizeObserver); }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const g = grid = await SpreadsheetGridHarness.csv('a,b\n1,2\n', ports).mountShell();
    const root = g.wrapper!.get('.spreadsheet-grid').element;
    const canvases = [...root.querySelectorAll('canvas')];
    let canvasTop = 180;
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({ top:40, left:0, width:800, height:600 } as DOMRect);
    canvases.forEach((canvas, index) => vi.spyOn(canvas, 'getBoundingClientRect').mockImplementation(() => ({
      top: index === canvases.length - 1 ? canvasTop : 0,
      left:0,
      width:index === canvases.length - 1 ? 800 : 100,
      height:index === canvases.length - 1 ? 600 : 20,
    } as DOMRect)));

    // Mounting measures before the test can install its geometry spies. Re-run the shell's
    // observer-driven measurement with the mocked geometry so the first assertion is meaningful.
    observers.forEach(observer => observer.trigger());
    await g.settle();

    // The filter control now belongs to the toggleable Formatting toolbar under View.
    const viewMenu = g.wrapper!.findAll('button').find(button => button.text() === 'View');
    await viewMenu!.trigger('click');
    const formattingToggle = [...document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitemcheckbox"]')].find(button => button.textContent?.includes('Formatting toolbar'));
    expect(formattingToggle).toBeDefined();
    if (formattingToggle?.getAttribute('aria-checked') !== 'true') formattingToggle?.click();
    await g.settle();
    await g.wrapper!.get('button[aria-label="Filter"]').trigger('click');
    await g.settle();
    const overlay = () => g.wrapper!.get('[aria-label="Column filters"]').attributes('style');
    expect(overlay()).toContain('top: 140px');

    canvasTop = 260;
    observers.forEach(observer => observer.trigger());
    await g.settle();
    expect(overlay()).toContain('top: 220px');
  });

});

describe('S4 · Backspace and Delete clear the selection and undo in one step (whole Shell mounted; the Shell binds the keys)', () => {
  // risk: data loss / data accuracy — Backspace on a selected cell must clear the saved value the way
  // Google Sheets does, and the clear must itself be undoable from the keyboard.
  it('Backspace on a selected cell clears it in the document, Cmd-Z brings it back, and Cmd-S saves the clear', async() => {
    const g = grid = await SpreadsheetGridHarness.csv('name,qty\nalpha,1\nbeta,2\n', ports).mountShell();

    await g.select(1, 0);
    await g.press('Backspace', {}, g.focusedGrid());
    expect(g.stored(1, 0)).toBe('');
    expect(g.stored(2, 0)).toBe('beta');

    await g.undo();
    expect(g.stored(1, 0)).toBe('alpha');
    await g.redo();
    expect(g.stored(1, 0)).toBe('');

    await g.press('s', { meta: true }, g.focusedGrid());
    await g.settle(300);
    expect(new TextDecoder().decode(g.port.currentBytes)).toContain(',1');
    expect(new TextDecoder().decode(g.port.currentBytes)).not.toContain('alpha');
  });

  // risk: data loss — one Delete is one user action, so one Cmd-Z must bring the value back
  it('Delete on a selected cell clears it, and a single Cmd-Z brings it back', async() => {
    const g = grid = await SpreadsheetGridHarness.csv('name,qty\nalpha,1\nbeta,2\n', ports).mountShell();

    await g.select(1, 0);
    await g.press('Delete', {}, g.focusedGrid());
    expect(g.stored(1, 0)).toBe('');

    await g.undo();
    expect(g.stored(1, 0)).toBe('alpha');
  });
});
