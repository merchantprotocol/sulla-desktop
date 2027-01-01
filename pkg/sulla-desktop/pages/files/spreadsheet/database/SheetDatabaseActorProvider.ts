// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbActor } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export type SheetDatabaseActorResolver = () => Promise<SheetDbActor>;

/** Supplies the signed-in person identity to the database without coupling views to account storage. */
export class SheetDatabaseActorProvider {
  constructor(private readonly resolveActor:SheetDatabaseActorResolver) {}

  current():Promise<SheetDbActor> {
    return this.resolveActor();
  }
}
