// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InlineBrowserControlAction } from './InlineBrowserCardPresenter';
import type { InlineBrowserSessionStore } from './InlineBrowserSessionStore';
import type { ChatActionToastController } from './ChatActionToastController';

/** Executes the shared card/pane ownership action and reports recoverable IPC failures. */
export class InlineBrowserControlActions {
  constructor(
    private readonly store: InlineBrowserSessionStore,
    private readonly toastController: ChatActionToastController,
  ) {}

  async run(sessionId: string, action: InlineBrowserControlAction): Promise<void> {
    if (!action) return;
    try {
      if (action === 'hand_back') await this.store.handBack(sessionId);
      else await this.store.takeControl(sessionId);
    } catch {
      this.toastController.show(action === 'hand_back'
        ? 'Could not hand the browser back to Sulla.'
        : 'Could not take control of the browser.');
    }
  }
}
