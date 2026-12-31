// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Plugin, PluginKey, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

/**
 * Marks the one table that holds the selection with an `is-active` node decoration.
 * Driven by editor state, so the class follows every selection change, including
 * selection-only transactions that never re-render the table node view.
 */
export class ActiveTableTracker {
  static readonly activeClass='is-active';
  private readonly key=new PluginKey('sullaActiveTable');

  constructor(private readonly isEditable:()=>boolean,private readonly tableTypeName='table'){}

  /** Document position of the innermost table containing the selection head, if any. */
  activeTablePosition(state:EditorState):number|undefined{
    const $head=state.selection.$head;
    for(let depth=$head.depth;depth>0;depth--){
      if($head.node(depth).type.name===this.tableTypeName)return $head.before(depth);
    }
    return undefined;
  }

  decorations(state:EditorState):DecorationSet{
    if(!this.isEditable())return DecorationSet.empty;
    const position=this.activeTablePosition(state);
    const table=position===undefined?null:state.doc.nodeAt(position);
    if(position===undefined||!table)return DecorationSet.empty;
    return DecorationSet.create(state.doc,[Decoration.node(position,position+table.nodeSize,{class:ActiveTableTracker.activeClass})]);
  }

  plugin():Plugin{
    return new Plugin({key:this.key,props:{decorations:state=>this.decorations(state)}});
  }
}
