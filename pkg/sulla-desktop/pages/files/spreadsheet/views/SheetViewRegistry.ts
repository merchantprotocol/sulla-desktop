// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Component } from 'vue';

import type {
  SheetDatabase,
  SheetDbActor,
  SheetDbOperation,
  SheetDbView,
  SheetDbViewKind,
} from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export type SheetViewOperationRunner = (operations:readonly SheetDbOperation[]) => boolean;

/** Common component contract for independently implemented database views. */
export interface SheetViewComponentProps {
  database:SheetDatabase;
  sheetId:string;
  view:SheetDbView;
  actor:SheetDbActor;
  revision:number;
  applyOperations:SheetViewOperationRunner;
}

/** Per-editor registry. Calendar, timeline and form views can register without coupling to the shell. */
export class SheetViewRegistry {
  private readonly components = new Map<SheetDbViewKind, Component>();

  register(kind:SheetDbViewKind, component:Component):void {
    this.components.set(kind, component);
  }

  resolve(kind:SheetDbViewKind):Component | undefined {
    return this.components.get(kind);
  }

  supports(kind:SheetDbViewKind):boolean {
    return this.components.has(kind);
  }
}
