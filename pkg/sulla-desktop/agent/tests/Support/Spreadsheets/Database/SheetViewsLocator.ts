// SPDX-License-Identifier: GPL-2.0-or-later
import type {
  SheetDatabase,
  SheetDbColumn,
  SheetDbOperation,
  SheetDbRow,
  SheetDbStatusOption,
  SheetDbView,
  SheetDbViewKind,
} from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

export type OperationRunner = (operations: readonly SheetDbOperation[]) => boolean;

export interface BoardController { move(rowId: string, destination: SheetDbStatusOption): boolean }
export interface BoardSnapshot {
  statusColumn: SheetDbColumn | undefined;
  lanes: readonly { option: SheetDbStatusOption; rows: readonly SheetDbRow[] }[];
  unassigned: readonly SheetDbRow[];
}
export interface BoardRowsProvider { load(database: SheetDatabase, sheetId: string, view: SheetDbView): BoardSnapshot }
export interface BoardVirtualizer { window(scrollTop: number, viewportHeight: number, rowCount: number): { start: number; end: number; before: number; after: number } }
export interface ColumnPolicy { visible(columns: readonly SheetDbColumn[]): SheetDbColumn[] }
export interface ViewController {
  views(): readonly SheetDbView[];
  create(kind: SheetDbViewKind, name?: string): SheetDbView;
  save(view: SheetDbView): boolean;
  rename(view: SheetDbView, name: string): boolean;
  remove(viewId: string): boolean;
}

type Constructor = new (...args: any[]) => any;

/**
 * Finds the Board + saved views layer (S4, pages/files/spreadsheet/views) by file, so the specs
 * load and skip cleanly on branches where S4 has not merged yet.
 */
export class SheetViewsLocator {
  constructor(private readonly modules: Record<string, Record<string, unknown>>) {}

  get built(): boolean {
    return ['SheetBoardController', 'SheetBoardRowsProvider', 'SheetViewController', 'SheetViewColumnPolicy', 'SheetDatabaseViewDataSource']
      .every(name => this.find(name) !== undefined);
  }

  boardController(database: SheetDatabase, sheetId: string, statusColumnId: string, run: OperationRunner): BoardController {
    return new (this.require('SheetBoardController'))(database, sheetId, statusColumnId, run);
  }

  boardRows(): BoardRowsProvider {
    return new (this.require('SheetBoardRowsProvider'))();
  }

  virtualizer(): BoardVirtualizer {
    return new (this.require('SheetBoardVirtualizer'))();
  }

  columnPolicy(): ColumnPolicy {
    return new (this.require('SheetViewColumnPolicy'))();
  }

  viewController(database: SheetDatabase, sheetId: string, run: OperationRunner, ids?: { next(): string }): ViewController {
    return new (this.require('SheetViewController'))(database, sheetId, run, ids);
  }

  viewDataSource(database: SheetDatabase, view?: SheetDbView): SheetDatabase {
    return new (this.require('SheetDatabaseViewDataSource'))(database, view);
  }

  component(fileName: string): unknown {
    const entry = Object.entries(this.modules).find(([path]) => path.endsWith(`/${ fileName }.vue`));

    if (!entry) throw new Error(`No ${ fileName }.vue under pages/files/spreadsheet/views`);

    return entry[1].default;
  }

  private find(name: string): Constructor | undefined {
    const entry = Object.entries(this.modules).find(([path]) => path.endsWith(`/${ name }.ts`));

    return entry?.[1][name] as Constructor | undefined;
  }

  private require(name: string): Constructor {
    const found = this.find(name);

    if (!found) throw new Error(`No exported ${ name } under pages/files/spreadsheet/views`);

    return found;
  }
}
