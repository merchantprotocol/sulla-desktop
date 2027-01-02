// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetChromePreferences, type SpreadsheetChromeVisibility, type SpreadsheetStorageLike } from './SpreadsheetChromePreferences';

export interface SpreadsheetDocumentChromePreferences extends SpreadsheetChromeVisibility {
  connectedSitesPanel:boolean;
  fileInfoPanel:boolean;
  freezeHeader:boolean;
}

/** Keeps the document chrome preferences together while delegating the two bar toggles to their existing store. */
export class SpreadsheetDocumentMenuController {
  private static readonly STORAGE_KEY = 'sulla.spreadsheet.document-menu.visibility.v1';
  private readonly chromePreferences:SpreadsheetChromePreferences;

  constructor(private readonly storage:SpreadsheetStorageLike | undefined = SpreadsheetDocumentMenuController.browserStorage()) {
    this.chromePreferences = new SpreadsheetChromePreferences(storage);
  }

  load():SpreadsheetDocumentChromePreferences {
    const bars = this.chromePreferences.load();
    const defaults:SpreadsheetDocumentChromePreferences = {
      ...bars,
      connectedSitesPanel:false,
      fileInfoPanel:false,
      freezeHeader:false,
    };
    if (!this.storage) return defaults;

    try {
      const raw = this.storage.getItem(SpreadsheetDocumentMenuController.STORAGE_KEY);
      if (!raw) return defaults;
      const stored = JSON.parse(raw) as Partial<SpreadsheetDocumentChromePreferences>;
      return {
        ...bars,
        connectedSitesPanel:typeof stored.connectedSitesPanel === 'boolean' ? stored.connectedSitesPanel : defaults.connectedSitesPanel,
        fileInfoPanel:typeof stored.fileInfoPanel === 'boolean' ? stored.fileInfoPanel : defaults.fileInfoPanel,
        freezeHeader:typeof stored.freezeHeader === 'boolean' ? stored.freezeHeader : defaults.freezeHeader,
      };
    }
    catch {
      return defaults;
    }
  }

  save(preferences:SpreadsheetDocumentChromePreferences):void {
    this.chromePreferences.save({
      formattingToolbar:preferences.formattingToolbar,
      formulaBar:preferences.formulaBar,
    });
    if (!this.storage) return;
    try {
      this.storage.setItem(SpreadsheetDocumentMenuController.STORAGE_KEY, JSON.stringify({
        connectedSitesPanel:Boolean(preferences.connectedSitesPanel),
        fileInfoPanel:Boolean(preferences.fileInfoPanel),
        freezeHeader:Boolean(preferences.freezeHeader),
      }));
    }
    catch {
      // A storage failure must not make an in-memory view toggle unusable.
    }
  }

  private static browserStorage():SpreadsheetStorageLike | undefined {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  }
}
