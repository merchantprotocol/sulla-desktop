// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { RichBlockMenuModel, type RichBlockMenuItem } from './RichBlockMenuModel';

const items:RichBlockMenuItem[]=[
  {id:'heading',label:'Heading 2',description:'Section heading',group:'Text',keywords:'h2',command:'heading-2'},
  {id:'table',label:'Table',description:'Rows and columns',group:'Insert',keywords:'grid cells',command:'table'},
];

describe('RichBlockMenuModel',()=>{
  it('filters by label and keyboard-selects the matching block',()=>{
    // risk: editor usability — slash-menu text must select the intended block, not become document text.
    const model=new RichBlockMenuModel(items);
    model.setQuery('grid');
    expect(model.items.map(item=>item.id)).toEqual(['table']);
    expect(model.handleKey({key:'Enter'} as KeyboardEvent)).toEqual({kind:'insert',item:items[1]});
  });

  it('closes on Escape without changing the document menu selection',()=>{
    // risk: editor usability — Escape must dismiss the slash menu rather than submit a command.
    const model=new RichBlockMenuModel(items);
    expect(model.handleKey({key:'Escape'} as KeyboardEvent)).toEqual({kind:'close'});
  });
});
