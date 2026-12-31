// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DesktopTabSnapshot } from '@pkg/shared/DesktopTabCommands';

/**
 * What an agent may read from a tab.
 *  - `full`: page summary (text, headings, controls) and a screenshot.
 *  - `browser-text`: title, URL and visible text only, and only when the
 *    existing browser tools can already read that tab. No screenshot.
 *  - `refused`: nothing beyond the tab list entry.
 */
export type DesktopTabReadScope = 'full' | 'browser-text' | 'refused';

export interface DesktopTabDecision<T> {
  value:   T;
  reason?: string;
}

/**
 * Privacy rules for the desktop tab tools, in one place.
 *
 * - App views (chat, files, routines, ...) and agent-opened tabs are readable.
 * - Browser tabs the human opened get no more than background_browse `read`
 *   already gives on them (title, URL, visible text); never a screenshot.
 * - The Password Manager view is never read: it renders vault data.
 * - Agents may close only tabs an agent opened. Agent-opened Files tabs stay
 *   human-owned for close operations because the tab descriptor cannot prove
 *   that the human has not made unsaved edits, even after switching away.
 * Cookies, storage, password field values and vault data are never returned
 * by any tab tool (the summary script also redacts sensitive inputs).
 */
export class DesktopTabAccessPolicy {
  private static readonly SEALED_MODES = new Set(['vault']);

  readScope(tab: DesktopTabSnapshot): DesktopTabDecision<DesktopTabReadScope> {
    if (DesktopTabAccessPolicy.SEALED_MODES.has(tab.mode)) {
      return { value: 'refused', reason: 'The Password Manager tab shows vault data, which agents never read.' };
    }
    if (tab.kind === 'browser' && !tab.openedByAgent) {
      return { value: 'browser-text', reason: 'The human opened this browser tab, so only its title, URL and visible text are readable (the same as browser/background_browse read), and no screenshot is taken.' };
    }
    return { value: 'full' };
  }

  canClose(tab: DesktopTabSnapshot, callerId?: string): DesktopTabDecision<boolean> {
    if (tab.openedByCallerId && tab.openedByCallerId !== callerId) {
      return { value: false, reason: `Refused: "${ tab.title || tab.id }" was opened by another agent (${ tab.openedByCallerId }). Only that agent may close it.` };
    }
    if (tab.openedByAgent && tab.kind === 'files') {
      return { value: false, reason: `Refused: "${ tab.title || tab.id }" is an agent-opened Files tab. Agents cannot close Files tabs because the human may have unsaved edits, even after switching away.` };
    }
    if (tab.openedByAgent && tab.active) {
      return { value: false, reason: `Refused: "${ tab.title || tab.id }" is the active tab. Switch away before closing it so an in-use tab cannot be removed.` };
    }
    if (tab.openedByAgent) return { value: true };
    return { value: false, reason: `Refused: "${ tab.title || tab.id }" is the human's own tab. Agents may close only tabs an agent opened.` };
  }
}
