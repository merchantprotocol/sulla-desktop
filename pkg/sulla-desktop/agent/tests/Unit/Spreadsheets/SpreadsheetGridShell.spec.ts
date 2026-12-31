// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
/**
 * Story B16 / UX-EXPECTATIONS S4 (Jonathon, 2026-12-31): Cmd-Z / Shift-Cmd-Z undo and redo every grid
 * action, and Cmd-S saves. These shortcuts belong to SpreadsheetEditorShell.vue (a window keydown
 * listener), so here the whole Shell is mounted in jsdom with its real controller, Univer grid,
 * codecs and save scheduler. Only the Desktop Files IPC port is in memory.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { GridPortHolder, JsdomGridEnvironment, SpreadsheetGridHarness } from '../../Support/Spreadsheets/SpreadsheetGridHarness';

const holder = vi.hoisted(() => ({ port: undefined as unknown }));

vi.mock('../../../../pages/files/spreadsheet/io/DesktopSpreadsheetFileIoPort', () => ({
  DesktopSpreadsheetFileIoPort: class {
    read(...args: unknown[]) { return (holder.port as { read: (...a: unknown[]) => unknown }).read(...args); }
    save(...args: unknown[]) { return (holder.port as { save: (...a: unknown[]) => unknown }).save(...args); }
    watch(...args: unknown[]) { return (holder.port as { watch: (...a: unknown[]) => unknown }).watch(...args); }
  },
}));
vi.mock('@pkg/composables/useBrowserTabs', () => ({ registerBrowserTabCloseGuard: () => () => undefined }));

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

});
