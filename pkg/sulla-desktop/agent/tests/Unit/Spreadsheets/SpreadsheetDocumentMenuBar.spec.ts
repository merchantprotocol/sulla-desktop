// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import SpreadsheetDocumentMenuBar from '../../../../pages/files/spreadsheet/chrome/SpreadsheetDocumentMenuBar.vue';
import type { SpreadsheetDocumentMenuState } from '../../../../pages/files/spreadsheet/chrome/SpreadsheetDocumentMenuContracts';
import { SpreadsheetDocumentMenuController } from '../../../../pages/files/spreadsheet/chrome/SpreadsheetDocumentMenuController';
import type { SpreadsheetStorageLike } from '../../../../pages/files/spreadsheet/chrome/SpreadsheetChromePreferences';

const state:SpreadsheetDocumentMenuState = {
  fileName:'jobs.xlsx', saveStatus:'saved', saveLabel:'Saved', canUndo:false, canRedo:false,
  canRenameFile:true, canRestorePreviousVersion:false, canManageSheets:true, hasActiveCell:false,
  hasActiveRow:false, hasMultipleColumns:true, databaseAvailable:true, databaseModeActive:true,
  activeViewKind:'grid', activeViewId:'', activeViewName:'All rows', activeFilterCount:0, savedViews:[],
  showFormattingToolbar:true, showFormulaBar:true, activeDock:null, freezeHeader:false,
  sortDirection:null, boardGroupOptions:[], activeBoardGroupColumnId:'',
  selectedCellStyle:{ bold:false, italic:false, horizontalAlign:null, numberFormat:null, wrap:false },
};

describe('Spreadsheet document menus', () => {
  // Story: Jonathon can switch among the document menus without closing the menu, including from the compact menu switcher, so the consolidated spreadsheet controls remain reachable.
  // Asked: 2027-01-01 · Source: Epic E frozen feature brief E1, approved card 03f99a24.
  // Catches: hover-switch and compact menu-switch interactions dismissing the dropdown before its requested command can be reached.
  it('switches an open menu from its top-level trigger or teleported compact switcher and closes on outside interaction', async() => {
    const wrapper = mount(SpreadsheetDocumentMenuBar, {
      attachTo:document.body,
      props:{ state, canDeleteActiveSheet:true, canMoveSheetLeft:true, canMoveSheetRight:true },
    });
    try {
      const topLevel = wrapper.get('nav[aria-label="Document menus"]');
      const menuNames = ['File', 'Edit', 'View', 'Insert', 'Format', 'Data'];
      await topLevel.findAll('button').find(button => button.text() === 'File')!.trigger('click');
      expect(document.body.querySelector('[role="menu"][aria-label="File menu"]')).not.toBeNull();

      for (const name of menuNames.slice(1)) {
        await topLevel.findAll('button').find(button => button.text() === name)!.trigger('mouseenter');
        expect(document.body.querySelector(`[role="menu"][aria-label="${ name } menu"]`)).not.toBeNull();
      }

      const compactTabs = [...document.body.querySelectorAll<HTMLButtonElement>('[role=group][aria-label="Choose menu"] button')];
      expect(compactTabs.length).toBeGreaterThan(0);
      compactTabs.find(button => button.textContent === 'Data')?.click();
      await wrapper.vm.$nextTick();
      expect(document.body.querySelector('[role="menu"][aria-label="Data menu"]')).not.toBeNull();

      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles:true }));
      await wrapper.vm.$nextTick();
      expect(document.body.querySelector('[role="menu"]')).toBeNull();
    }
    finally {
      wrapper.unmount();
    }
  });

  // Story: Jonathon can hide the Formatting and Formula bars and keep those choices after reopening the spreadsheet, so the editor returns to his working layout.
  // Asked: 2027-01-01 · Source: Epic E frozen feature brief E2, approved card 03f99a24.
  // Catches: a saved bar visibility choice being lost when the document menu controller is recreated.
  it('persists formatting and formula bar visibility across controller reloads', () => {
    const values = new Map<string, string>();
    const storage:SpreadsheetStorageLike = {
      getItem(key) { return values.get(key) ?? null; },
      setItem(key, value) { values.set(key, value); },
    };
    const first = new SpreadsheetDocumentMenuController(storage);
    first.save({ ...first.load(), formattingToolbar:false, formulaBar:false });

    const reopened = new SpreadsheetDocumentMenuController(storage).load();
    expect(reopened.formattingToolbar).toBe(false);
    expect(reopened.formulaBar).toBe(false);
  });

  // Story: Jonathon can change view and bar settings from View and reach sort/filter from Data, so saved spreadsheet controls remain available from the consolidated menus.
  // Asked: 2027-01-01 · Source: Epic E frozen feature brief E2, approved card 03f99a24.
  // Catches: menu actions failing to reach the view, saved-view, visibility, sort, or filter handlers.
  it('dispatches saved-view, bar visibility, sort, and filter actions from their menus', async() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const wrapper = mount(SpreadsheetDocumentMenuBar, {
      attachTo:document.body,
      props:{
        state:{ ...state, savedViews:[{ id:'view-1', name:'Open jobs', kind:'grid' }] },
        canDeleteActiveSheet:true, canMoveSheetLeft:true, canMoveSheetRight:true,
      },
    });
    try {
      const topLevel = wrapper.get('nav[aria-label="Document menus"]');
      await topLevel.findAll('button').find(button => button.text() === 'View')!.trigger('click');
      const savedView = [...document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')].find(button => button.textContent?.includes('Open jobs'));
      savedView?.click();
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted('saved-view')).toEqual([['view-1']]);

      await topLevel.findAll('button').find(button => button.text() === 'View')!.trigger('click');
      const checkboxes = [...document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitemcheckbox"]')];
      checkboxes.find(button => button.textContent?.includes('Formatting toolbar'))?.click();
      await wrapper.vm.$nextTick();
      await topLevel.findAll('button').find(button => button.text() === 'View')!.trigger('click');
      const formulaCheckboxes = [...document.body.querySelectorAll<HTMLButtonElement>('button[role=menuitemcheckbox]')];
      formulaCheckboxes.find(button => button.textContent?.includes('Formula'))?.click();
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted('action')).toContainEqual(['toggle-formatting-toolbar']);
      expect(wrapper.emitted('action')).toContainEqual(['toggle-formula-bar']);

      await topLevel.findAll('button').find(button => button.text() === 'Data')!.trigger('click');
      const dataMenu = document.body.querySelector('[role="menu"][aria-label="Data menu"]')!;
      (dataMenu.querySelector('button[role="menuitem"]') as HTMLButtonElement).click();
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted('action')).toContainEqual(['sort']);
      await topLevel.findAll('button').find(button => button.text() === 'Data')!.trigger('click');
      [...document.body.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Data menu"] button')].find(button => button.textContent?.includes('Filter'))?.click();
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted('action')).toContainEqual(['filter']);
    }
    finally {
      wrapper.unmount();
      vi.unstubAllGlobals();
    }
  });

});
