// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface SheetDatabaseGridKeyboardActions {
  move(rowDelta:number, columnDelta:number, wrapColumns?:boolean, addAtEnd?:boolean):void;
  edit(initialText?:string):void;
  clear():void;
  cancel():void;
  commitAndMove(rowDelta:number, columnDelta:number):void;
}

export interface SheetDatabaseGridKeyboardState {
  selected:boolean;
  editing:boolean;
  readOnly:boolean;
  type?:string;
}

/** Owns the keyboard mapping for the typed grid; component code supplies the state transitions. */
export class SheetDatabaseGridKeyboardController {
  handle(event:KeyboardEvent, state:SheetDatabaseGridKeyboardState, actions:SheetDatabaseGridKeyboardActions):boolean {
    const key = event.key;
    if (event.defaultPrevented || this.isNativeEditor(event.target)) return false;
    if (!state.selected) return false;

    if (key === 'Escape' && state.editing) {
      event.preventDefault();
      event.stopPropagation();
      actions.cancel();
      return true;
    }
    if (state.editing) return false;
    if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      const rowDelta = key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0;
      const columnDelta = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0;
      actions.move(rowDelta, columnDelta, false, false);
      return true;
    }
    if (key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      actions.move(0, event.shiftKey ? -1 : 1, true, !event.shiftKey);
      return true;
    }
    if (key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) actions.move(-1, 0, false, false);
      else if (!state.readOnly) actions.edit();
      return true;
    }
    if ((key === 'Backspace' || key === 'Delete') && !state.readOnly) {
      event.preventDefault();
      event.stopPropagation();
      actions.clear();
      return true;
    }
    if (!state.readOnly && state.type !== 'checkbox' && key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      actions.edit(key);
      return true;
    }
    return false;
  }

  private isNativeEditor(target:EventTarget | null):boolean {
    return target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(target.tagName));
  }
}
