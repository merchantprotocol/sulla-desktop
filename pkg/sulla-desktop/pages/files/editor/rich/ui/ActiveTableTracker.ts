// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { EditorState } from 'prosemirror-state';

/** Checks whether the editor selection overlaps one table's document range. */
export class ActiveTableTracker {
  isSelectionInside(state:EditorState,tablePosition:number|undefined,tableSize:number):boolean{
    if(tablePosition===undefined)return false;
    const {from,to}=state.selection;
    return from<tablePosition+tableSize&&to>tablePosition;
  }
}
