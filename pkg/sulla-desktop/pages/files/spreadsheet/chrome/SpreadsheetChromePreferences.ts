// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface SpreadsheetChromeVisibility {
  formattingToolbar:boolean;
  formulaBar:boolean;
}

export interface SpreadsheetStorageLike {
  getItem(key:string):string | null;
  setItem(key:string, value:string):void;
}

/** Persists optional spreadsheet bar visibility toggles (Formatting toolbar and Formula bar). */
export class SpreadsheetChromePreferences {
  private static readonly STORAGE_KEY = 'sulla.spreadsheet.chrome.visibility.v1';

  constructor(
    private readonly storage:SpreadsheetStorageLike | undefined = typeof window !== 'undefined' ? window.localStorage : undefined,
  ) {}

  load():SpreadsheetChromeVisibility {
    const defaults:SpreadsheetChromeVisibility = { formattingToolbar:true, formulaBar:true };
    if (!this.storage) return defaults;

    try {
      const raw = this.storage.getItem(SpreadsheetChromePreferences.STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw) as Partial<SpreadsheetChromeVisibility>;
      return {
        formattingToolbar:typeof parsed.formattingToolbar === 'boolean' ? parsed.formattingToolbar : defaults.formattingToolbar,
        formulaBar:typeof parsed.formulaBar === 'boolean' ? parsed.formulaBar : defaults.formulaBar,
      };
    }
    catch {
      return defaults;
    }
  }

  save(visibility:SpreadsheetChromeVisibility):void {
    if (!this.storage) return;
    try {
      this.storage.setItem(SpreadsheetChromePreferences.STORAGE_KEY, JSON.stringify({
        formattingToolbar:Boolean(visibility.formattingToolbar),
        formulaBar:Boolean(visibility.formulaBar),
      }));
    }
    catch {
      // Ignore storage quota or private-mode errors; in-memory state still updates live.
    }
  }
}
