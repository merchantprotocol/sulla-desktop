// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  SheetDatabase,
  SheetDbOperation,
  SheetDbView,
  SheetDbViewKind,
} from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import type { SheetViewOperationRunner } from './SheetViewRegistry';

export interface SheetViewIdSource {
  next():string;
}

export interface SheetViewKindSelection {
  readonly saved:boolean;
  readonly view?:SheetDbView;
}

export class SheetViewIdGenerator implements SheetViewIdSource {
  next():string {
    if (globalThis.crypto?.randomUUID) return `view-${globalThis.crypto.randomUUID()}`;
    return `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

/** Owns saved-view creation and mutations; every write uses the database operation/scheduler seam. */
export class SheetViewController {
  constructor(
    private readonly database:SheetDatabase,
    private readonly sheetId:string,
    private readonly run:SheetViewOperationRunner,
    private readonly ids:SheetViewIdSource = new SheetViewIdGenerator(),
  ) {}

  views():readonly SheetDbView[] {
    return this.database.schema().views.filter(view => view.sheetId === this.sheetId);
  }

  resolveKind(kind:SheetDbViewKind, activeViewId = ''):SheetViewKindSelection {
    const candidates = this.views().filter(view => view.kind === kind);
    const existing = candidates.find(view => view.id === activeViewId)
      ?? candidates.find(view => view.filters.length === 0)
      ?? candidates[0];

    if (existing) return { saved:true, view:existing };
    if (kind === 'grid') return { saved:false };
    return { saved:false, view:this.create(kind) };
  }

  create(kind:SheetDbViewKind, name?:string):SheetDbView {
    const table = this.database.schema().tables.find(candidate => candidate.sheetId === this.sheetId);
    const status = table?.columns.find(column => column.type === 'status');
    const baseName = kind === 'grid' ? 'Grid view' : `${kind[0]?.toLocaleUpperCase('en-US') ?? ''}${kind.slice(1)} view`;
    return {
      id:this.ids.next(),
      name:name?.trim() || baseName,
      kind,
      sheetId:this.sheetId,
      filters:[],
      sort:[],
      hiddenColumnIds:[],
      ...(kind === 'board' && status ? { groupByColumnId:status.id } : {}),
    };
  }

  save(view:SheetDbView):boolean {
    return this.apply([{ op:'save-view', view:{ ...view, sheetId:this.sheetId } }]);
  }

  rename(view:SheetDbView, name:string):boolean {
    const nextName = name.trim();
    if (!nextName || nextName === view.name) return false;
    return this.save({ ...view, name:nextName });
  }

  remove(viewId:string):boolean {
    return this.apply([{ op:'delete-view', viewId }]);
  }

  removeFilter(view:SheetDbView, filterIndex:number):boolean {
    if (!Number.isInteger(filterIndex) || filterIndex < 0 || filterIndex >= view.filters.length) return false;
    return this.save({ ...view, filters:view.filters.filter((_, index) => index !== filterIndex) });
  }

  private apply(operations:readonly SheetDbOperation[]):boolean {
    return this.run(operations);
  }
}
