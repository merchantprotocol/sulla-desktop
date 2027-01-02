// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbActor } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export interface SheetDatabasePersonSuggestion { id:string; name:string; kind:'person' | 'agent' }

/** Builds person/agent suggestions from the actor, typed cells, people sheets and audit activity. */
export class SheetDatabasePersonSuggestionProvider {
  suggestions(database:SheetDatabase, actor:SheetDbActor):SheetDatabasePersonSuggestion[] {
    const suggestions:SheetDatabasePersonSuggestion[] = [];
    const add = (raw:string, kind:'person' | 'agent'):void => {
      const name = raw.trim().replace(/^agent:/i, '');
      if (!name) return;
      suggestions.push({ id:`${kind}:${name.toLocaleLowerCase('en-US')}`, name, kind });
    };
    add(actor.name || actor.id, actor.kind);
    add('Sulla', 'agent');

    for (const table of database.schema().tables) {
      const peopleSheet = /(?:crew|people|person|team|staff)/i.test(table.sheetName ?? '');
      const primary = table.columns.find(column => column.primary) ?? table.columns[0];
      for (const row of database.listRows(table.sheetId)) {
        for (const column of table.columns) {
          const value = row.values[column.id];
          if (value?.type === 'person') add(value.text, /^agent:/i.test(value.text) ? 'agent' : 'person');
        }
        const value = primary ? row.values[primary.id] : undefined;
        if (peopleSheet && value?.type === 'text') add(value.text, 'person');
      }
      for (const entry of database.activity(table.sheetId)) add(entry.actor.name || entry.actor.id, entry.actor.kind);
    }

    const unique = new Map<string, SheetDatabasePersonSuggestion>();
    suggestions.forEach(item => unique.set(item.id, item));
    return [...unique.values()].sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity:'base' }));
  }
}
