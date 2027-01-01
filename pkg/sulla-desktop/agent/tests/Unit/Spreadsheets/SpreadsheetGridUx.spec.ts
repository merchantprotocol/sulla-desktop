// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
/**
 * Story B16 / UX-EXPECTATIONS "Spreadsheet grid" S1-S11 (Jonathon, 2026-12-31: "fully test the UI and
 * UX"): the grid behaves the way a Google Sheets / Excel user expects.
 *
 * Level: the real SpreadsheetEditorController opens the file on a grid host in jsdom, exactly as
 * SpreadsheetEditorShell.vue wires it (gateway, codecs, Univer session factory, save scheduler). Only
 * the Desktop Files IPC port is an in-memory versioned store, and jsdom gets a no-op canvas context
 * (Univer keeps selection, editing and undo in its model, not in pixels). Keys are real DOM keyboard
 * events into Univer. Placing the selection uses Univer's own range activation (what a cell click
 * does), because jsdom has no layout for canvas hit-testing. Shell-owned shortcuts (Cmd-Z/Cmd-S) are
 * covered with the whole Shell mounted in SpreadsheetGridShell.spec.ts.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { GridPortHolder, JsdomGridEnvironment, SpreadsheetGridHarness } from '../../Support/Spreadsheets/SpreadsheetGridHarness';

const ports = new GridPortHolder();
const PEOPLE = 'name,qty,price\nalpha,3,1.5\nbravo,1,2\ncharlie,2,4\n';
let grid: SpreadsheetGridHarness | undefined;

beforeAll(() => new JsdomGridEnvironment().install());
afterEach(async() => {
  await grid?.unmount();
  grid = undefined;
});

async function openCsv(text = PEOPLE): Promise<SpreadsheetGridHarness> {
  grid = await SpreadsheetGridHarness.csv(text, ports).mount();

  return grid;
}

async function openXlsx(rows: (string | number)[][]): Promise<SpreadsheetGridHarness> {
  grid = await SpreadsheetGridHarness.xlsx(ports, rows).mount();

  return grid;
}

describe('S1 · type, Enter/Tab commit and move, Esc cancels (controller + Univer grid, keyboard)', () => {
  // risk: data accuracy — typing over a cell replaces it, it never appends
  it('typing on a selected cell replaces its content; Enter commits and moves down', async() => {
    const g = await openCsv();

    await g.select(1, 1);
    await g.type('7');
    expect(g.editing()).toBe(true);
    await g.press('Enter');

    expect(g.editing()).toBe(false);
    expect(g.stored(1, 1)).toBe('7');
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 2, startColumn: 1 }));
  });

  it('Tab commits and moves right', async() => {
    const g = await openCsv();

    await g.select(1, 1);
    await g.type('9');
    await g.press('Tab');

    expect(g.stored(1, 1)).toBe('9');
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 1, startColumn: 2 }));
  });

  it('Shift-Enter commits and moves up; Shift-Tab commits and moves left', async() => {
    const g = await openCsv();

    await g.select(2, 1);
    await g.type('5');
    await g.press('Enter', { shift: true });
    expect(g.stored(2, 1)).toBe('5');
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 1, startColumn: 1 }));

    await g.select(2, 2);
    await g.type('8');
    await g.press('Tab', { shift: true });
    expect(g.stored(2, 2)).toBe('8');
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 2, startColumn: 1 }));
  });

  // risk: data accuracy — Esc must never write the half-typed value
  it('Esc cancels the edit and leaves the cell and the file unchanged', async() => {
    const g = await openCsv();

    await g.select(1, 1);
    await g.type('12345');
    await g.press('Escape');

    expect(g.editing()).toBe(false);
    expect(g.stored(1, 1)).toBe('3');
    expect(g.shown(1, 1)).toBe('3');
    expect(g.port.saves).toHaveLength(0);
  });
});

describe('S2 · F2 edits in place; the formula bar edits the same cell (controller + Univer grid, keyboard)', () => {
  it('F2 opens the selected cell for editing, and Enter without changes keeps the value and saves nothing', async() => {
    const g = await openCsv();

    await g.select(1, 0);
    await g.press('F2');
    expect(g.editing()).toBe(true);
    await g.press('Enter');
    expect(g.stored(1, 0)).toBe('alpha');
    expect(g.port.saves).toHaveLength(0);
  });
  // GAP: typing into the formula bar needs Univer's pointer focus on its own canvas editor, which jsdom
  // cannot hit-test; covered by the human check in UX-EXPECTATIONS S2.
});

describe('S3 · arrows move, Shift extends, Ctrl/Cmd jumps to the data edge, select all (controller + Univer grid, keyboard)', () => {
  it('arrow keys move the selection one cell', async() => {
    const g = await openCsv();

    await g.select(1, 1);
    await g.press('ArrowDown');
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 2, startColumn: 1 }));
    await g.press('ArrowRight');
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 2, startColumn: 2 }));
    await g.press('ArrowUp');
    await g.press('ArrowLeft');
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 1, startColumn: 1 }));
  });

  it('Shift-arrow extends the selection from the anchor', async() => {
    const g = await openCsv();

    await g.select(1, 0);
    await g.press('ArrowDown', { shift: true });
    await g.press('ArrowRight', { shift: true });
    expect(g.selection()).toEqual({ startRow: 1, startColumn: 0, endRow: 2, endColumn: 1 });
  });

  it('Ctrl/Cmd-arrow jumps to the edge of the data', async() => {
    const g = await openCsv();
    const jump = navigator.platform.toLowerCase().includes('mac') ? { meta: true } : { ctrl: true };

    await g.select(0, 0);
    await g.press('ArrowDown', jump);
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 3, startColumn: 0 }));
    await g.press('ArrowRight', jump);
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 3, startColumn: 2 }));
  });

  it('Ctrl/Cmd-A selects the whole data region', async() => {
    const g = await openCsv();
    const mod = navigator.platform.toLowerCase().includes('mac') ? { meta: true } : { ctrl: true };

    await g.select(1, 1);
    await g.press('a', mod);
    const selected = g.selection();

    expect(selected.startRow).toBe(0);
    expect(selected.startColumn).toBe(0);
    expect(selected.endRow).toBeGreaterThanOrEqual(3);
    expect(selected.endColumn).toBeGreaterThanOrEqual(2);
  });
});

describe('S4 · Delete clears values not formatting; undo/redo every action (controller + Univer grid)', () => {
  const rows = [['name', 'qty'], ['alpha', 3], ['bravo', 1], ['charlie', 2]];

  // risk: data accuracy — Delete must not strip formatting the user set
  it('Delete clears the selected values but keeps their formatting, and the clear is saved', async() => {
    const g = await openXlsx(rows);

    await g.select(1, 1, 2, 1);
    expect(g.editorController.applyStyle({ bold: true, numberFormat: '0.00' })).toBe(true);
    await g.settle();
    await g.press('Delete');

    expect(g.stored(1, 1)).toBe('');
    expect(g.stored(2, 1)).toBe('');
    const reopened = await g.reopened();
    const sheet = reopened.sheets[0].id;

    expect(reopened.readCell(sheet, { row: 1, col: 1 }).value.kind).toBe('empty');
    expect(reopened.readCell(sheet, { row: 1, col: 1 }).style).toEqual(expect.objectContaining({ bold: true, numberFormat: '0.00' }));
    expect(reopened.readCell(sheet, { row: 3, col: 1 }).value).toEqual(expect.objectContaining({ kind: 'number', value: 2 }));
  });

  it('Delete clears a selected range of values in a CSV and saves the clear', async() => {
    const g = await openCsv();

    await g.select(1, 1, 2, 2);
    await g.press('Delete');
    expect([g.stored(1, 1), g.stored(1, 2), g.stored(2, 1), g.stored(2, 2)]).toEqual(['', '', '', '']);
    expect(g.stored(3, 1)).toBe('2');
    await g.reopened();
    expect(new TextDecoder().decode(g.port.currentBytes)).toContain('alpha,,\nbravo,,\ncharlie,2,4');
  });

  // Backspace is bound by SpreadsheetEditorShell.vue's window keydown listener (Univer has no
  // Backspace-clears binding), so its test mounts the whole Shell: see SpreadsheetGridShell.spec.ts.

  // risk: data loss — undo must restore the document (and so the saved file), not just the pixels
  it('undo/redo replays a typed edit, a sort, a deleted column and bold, in order, into the saved document', async() => {
    const g = await openXlsx(rows);
    const sheet = () => g.document.sheets[0].id;
    const names = () => [1, 2, 3].map(row => g.stored(row, 0));
    const bold = () => g.document.readCell(sheet(), { row: 1, col: 0 }).style?.bold === true;

    await g.select(1, 1);
    await g.type('9');
    await g.press('Enter');
    expect(g.stored(1, 1)).toBe('9');

    await g.select(1, 1);
    expect(g.editorController.sortColumn('ascending', 1)).toBe(true);
    await g.settle();
    expect(names()).toEqual(['bravo', 'charlie', 'alpha']);

    await g.select(0, 1);
    expect(g.editorController.deleteColumns()).toBe(true);
    await g.settle();
    expect(g.document.sheets[0].colCount).toBe(1);

    await g.select(1, 0);
    expect(g.editorController.applyStyle({ bold: true })).toBe(true);
    await g.settle();
    expect(bold()).toBe(true);

    await g.undo();
    expect(bold()).toBe(false);
    await g.undo();
    expect(g.document.sheets[0].colCount).toBe(2);
    expect(g.stored(0, 1)).toBe('qty');
    await g.undo();
    expect(names()).toEqual(['alpha', 'bravo', 'charlie']);
    await g.undo();
    expect(g.stored(1, 1)).toBe('3');

    await g.redo();
    expect(g.stored(1, 1)).toBe('9');
    await g.redo();
    expect(names()).toEqual(['bravo', 'charlie', 'alpha']);
    await g.redo();
    expect(g.document.sheets[0].colCount).toBe(1);
    await g.redo();
    expect(bold()).toBe(true);

    const reopened = await g.reopened();

    expect(reopened.sheets[0].colCount).toBe(1);
    expect(reopened.readCell(reopened.sheets[0].id, { row: 1, col: 0 }).style?.bold).toBe(true);
  });

  // Story: Jonathon can undo and redo structural row/column edits so that insert/delete never strands data in history.
  // Asked: 2027-01-01 · Source: PR #5114 (R2-03).
  // Catches: structural edits mutating the sheet but not the controller history, or replaying a different shape.
  it('undoes and redoes an inserted row and deleted column through controller history', async() => {
    const g = await openXlsx([['a', 'b'], [1, 2], [3, 4]]);
    await g.select(1, 0);
    await g.command('sheet.command.insert-row-before', { value: 1 });
    expect(g.document.sheets[0].rowCount).toBe(4);
    expect(g.stored(2, 0)).toBe('1');
    await g.undo();
    expect(g.document.sheets[0].rowCount).toBe(3);
    expect(g.stored(1, 0)).toBe('1');
    await g.redo();
    expect(g.document.sheets[0].rowCount).toBe(4);
    expect(g.stored(2, 0)).toBe('1');

    await g.select(0, 1);
    await g.command('sheet.command.remove-col-confirm', { value: 1 });
    expect(g.document.sheets[0].colCount).toBe(1);
    await g.undo();
    expect(g.document.sheets[0].colCount).toBe(2);
    expect(g.stored(0, 1)).toBe('b');
    await g.redo();
    expect(g.document.sheets[0].colCount).toBe(1);
  });

  it('undo restores a filter and redo reapplies it', async() => {
    const g = await openXlsx(rows);

    expect(g.editorController.applyFilter(0, ['alpha'])).toBe(true);
    await g.settle();
    expect(g.snapshot?.sortFilter.visibleRows).toBe(1);
    await g.undo();
    expect(g.snapshot?.sortFilter.visibleRows).toBe(3);
    await g.redo();
    expect(g.snapshot?.sortFilter.visibleRows).toBe(1);
  });
});

describe('S5 · paste from Sheets/Excel/plain text keeps rows and columns (controller + Univer grid, paste event)', () => {
  it('pasting a tab-separated 2x2 block lands aligned at the selected cell and is saved', async() => {
    const g = await openCsv();
    const data = new Map([['text/plain', 'x1\ty1\nx2\ty2']]);
    const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };

    Object.defineProperty(event, 'clipboardData', { value: {
      types:   [...data.keys()],
      getData: (type: string) => data.get(type) ?? '',
      items:   [...data.entries()].map(([type, text]) => ({ kind: 'string', type, getAsString: (done: (value: string) => void) => done(text), getAsFile: () => null })),
      files:   [],
    } });
    await g.select(1, 1);
    g.cellEditor.focus();
    g.cellEditor.dispatchEvent(event);
    await g.settle(200);

    expect([g.stored(1, 1), g.stored(1, 2), g.stored(2, 1), g.stored(2, 2)]).toEqual(['x1', 'y1', 'x2', 'y2']);
    expect(g.stored(3, 1)).toBe('2');
  });
});

describe('S6 · "=" starts a formula (controller + Univer grid, keyboard)', () => {
  // risk: data accuracy — a typed formula is stored as a formula and shows its result
  it('typing =SUM(B2:B4) and Enter stores the formula and shows 6', async() => {
    const g = await openXlsx([['name', 'qty'], ['alpha', 3], ['bravo', 1], ['charlie', 2]]);

    await g.select(4, 1);
    await g.type('=SUM(B2:B4)');
    await g.press('Enter');
    await g.settle(200);

    expect(g.formula(4, 1)).toBe('SUM(B2:B4)');
    expect(g.shown(4, 1)).toBe('6');
  });
});

describe('S7 · column width and row/column insert/delete persist (controller + Univer grid, the Univer commands the header drag and menu items run)', () => {
  const rows = [['a', 'b', 'c'], [1, 2, 3], [4, 5, 6]];

  it('resizing a column (header edge drag ends in set-col-width) is saved in the workbook', async() => {
    const g = await openXlsx(rows);

    await g.select(0, 1);
    await g.command('sheet.command.set-worksheet-col-width', { value: 180 });
    const reopened = await g.reopened();
    const width = reopened.getColumnWidths?.(reopened.sheets[0].id).find(item => item.col === 1)?.width;

    expect(width).toBeDefined();
    expect(Math.abs((width ?? 0) - 180)).toBeLessThanOrEqual(2);
  });

  it('dragging a column header edge (delta-column-width, then pointer up) is saved in the workbook', async() => {
    const g = await openXlsx(rows);

    await g.select(0, 2);
    const before = g.workbook.getActiveSheet().getColumnWidth(2);

    await g.command('sheet.command.delta-column-width', { anchorCol: 2, deltaX: 64 });
    document.dispatchEvent(new Event('pointerup', { bubbles: true }));
    await g.settle(80);
    const reopened = await g.reopened();
    const width = reopened.getColumnWidths?.(reopened.sheets[0].id).find(item => item.col === 2)?.width;

    expect(Math.abs((width ?? 0) - (before + 64))).toBeLessThanOrEqual(2);
  });

  // GAP: double-click-to-fit measures rendered text; jsdom has no text metrics, so Univer computes no new
  // width. The persistence path it ends in (set-col-auto-width -> persisted widths) is the same one
  // exercised above.

  // risk: data loss — a row inserted from the menu must shift data in the saved file, not just on screen
  it.each([
    ['insert row before', 'sheet.command.insert-row-before', (doc: Doc) => [doc.cell(1, 0), doc.cell(2, 0), doc.rows], ['', '1', 4]],
    ['insert column before', 'sheet.command.insert-col-before', (doc: Doc) => [doc.cell(0, 1), doc.cell(0, 2), doc.cols], ['', 'b', 4]],
    ['delete row', 'sheet.command.remove-row-confirm', (doc: Doc) => [doc.cell(1, 0), doc.rows], ['4', 2]],
    ['delete column', 'sheet.command.remove-col-confirm', (doc: Doc) => [doc.cell(0, 1), doc.cols], ['c', 2]],
  ])('%s from the right-click menu changes the saved workbook', async(_label, id, read, expected) => {
    const g = await openXlsx(rows);

    await g.select(1, 1);
    // The menu items pass the row/column count from their number input (1 by default).
    await g.command(id as string, { value: 1 });
    const reopened = await g.reopened();

    expect((read as (doc: Doc) => unknown[])(new Doc(reopened))).toEqual(expected);
  });
});

describe('S8 · right-click menu has Cut/Copy/Paste and row/column actions (controller + Univer grid, menu registry)', () => {
  it('the cell right-click menu offers cut, copy, paste and row/column insert/delete', async() => {
    const g = await openXlsx([['a'], [1]]);
    const ids = g.contextMenuIds('contextMenu.mainArea');

    expect(ids).toEqual(expect.arrayContaining([
      'sheet.command.cut', 'sheet.command.copy', 'sheet.command.paste',
      'sheet.command.insert-row-before', 'sheet.command.insert-col-before',
      'sheet.command.remove-row-confirm', 'sheet.command.remove-col-confirm',
    ]));
  });

  it('the column-header menu offers insert, delete and width actions', async() => {
    const g = await openXlsx([['a'], [1]]);

    expect(g.contextMenuIds('contextMenu.colHeader')).toEqual(expect.arrayContaining([
      'sheet.command.remove-col-confirm', 'sheet.command.set-worksheet-col-width', 'sheet.command.set-col-auto-width',
    ]));
  });
});

describe('S9 · frozen rows (controller + Univer grid)', () => {
  it('freezing the header row is applied to the grid and saved in the workbook', async() => {
    const g = await openXlsx([['h1', 'h2'], [1, 2], [3, 4]]);

    expect(g.editorController.applyFreeze(1, 0)).toBe(true);
    await g.settle();
    const freeze = (g.workbook.getActiveSheet() as unknown as { getFreeze(): { ySplit: number; startRow: number } }).getFreeze();

    expect(freeze.ySplit).toBe(1);
    const reopened = await g.reopened();

    expect(reopened.sheets[0].frozen).toEqual({ rows: 1, cols: 0 });
  });
});

describe('S10 · natural numbers, dates, percents, currency; CSV leading zeros (controller + Univer grid, keyboard)', () => {
  it.each([
    ['5%', 'number', 0.05],
    ['$1,200', 'number', 1200],
    ['1,234.5', 'number', 1234.5],
  ])('typing %j is stored as a %s (%d), not as text', async(typed, kind, value) => {
    const g = await openXlsx([['v'], ['x']]);

    await g.select(1, 0);
    await g.type(typed);
    await g.press('Enter');
    const cell = g.document.readCell(g.sheetId, { row: 1, col: 0 });

    expect(cell.value.kind).toBe(kind);
    expect(cell.value.kind === 'number' ? cell.value.value : undefined).toBeCloseTo(value as number, 10);
  });

  it('typing a date like 12/31/2026 is recognised as a date, and percents/currency keep a matching format on save', async() => {
    const g = await openXlsx([['d', 'p', 'c'], ['x', 'x', 'x']]);

    await g.select(1, 0);
    await g.type('12/31/2026');
    await g.press('Tab');
    await g.type('5%');
    await g.press('Tab');
    await g.type('$1,200');
    await g.press('Enter');
    const reopened = await g.reopened();
    const sheet = reopened.sheets[0].id;
    const date = reopened.readCell(sheet, { row: 1, col: 0 });

    expect(['date', 'number']).toContain(date.value.kind);
    // Excel serial for 2026-12-31 is 46387.
    expect(date.value.kind === 'date' ? date.value.serial : date.value.kind === 'number' ? date.value.value : NaN).toBe(46387);
    expect.soft(date.style?.numberFormat ?? '', 'date format saved').toMatch(/[dmy]/iu);
    expect.soft(reopened.readCell(sheet, { row: 1, col: 1 }).style?.numberFormat ?? '', 'percent format saved').toContain('%');
    expect.soft(reopened.readCell(sheet, { row: 1, col: 2 }).style?.numberFormat ?? '', 'currency format saved').toMatch(/\$|currency/iu);
  });

  // risk: data accuracy — ids like 00123 must survive an edit elsewhere in the CSV
  it('leading-zero text in a CSV stays exactly as typed through an edit and save', async() => {
    const g = await openCsv('id,name\n00123,alpha\n0007,bravo\n');

    expect(g.stored(1, 0)).toBe('00123');
    await g.select(2, 1);
    await g.type('charlie');
    await g.press('Enter');
    await g.reopened();
    const text = new TextDecoder().decode(g.port.currentBytes);

    expect(text).toContain('00123,alpha');
    expect(text).toContain('0007,charlie');
  });
});

describe('S11 · a 50k-row sheet opens and Enter at the bottom edge keeps moving (controller + Univer grid)', () => {
  it('opens 50,000 rows and Enter commits and moves the active cell past the first screen', async() => {
    const { SeededCsvGenerator } = await import('../../Support/Spreadsheets/SeededCsvGenerator');
    const started = performance.now();
    const g = await openCsv(new SeededCsvGenerator().generate().toString('utf8'));
    const openMs = performance.now() - started;

    expect(g.document.sheets[0].rowCount).toBe(50_000);
    expect(openMs).toBeLessThan(15_000);
    await g.select(40, 1);
    await g.type('edge');
    await g.press('Enter');
    expect(g.stored(40, 1)).toBe('edge');
    expect(g.selection()).toEqual(expect.objectContaining({ startRow: 41, startColumn: 1 }));
  }, 60_000);
});

/** Reads a reopened document by row/col for the structure checks. */
class Doc {
  constructor(private readonly document: import('../../../../shared/spreadsheet/SpreadsheetContracts').SpreadsheetDocument) {}

  get rows(): number { return this.document.sheets[0].rowCount; }
  get cols(): number { return this.document.sheets[0].colCount; }

  cell(row: number, col: number): string {
    const value = this.document.readCell(this.document.sheets[0].id, { row, col }).value;

    return value.kind === 'empty' ? '' : value.kind === 'text' ? value.text : value.kind === 'number' ? String(value.value) : JSON.stringify(value);
  }
}
