// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TabHoverRequest } from '../shared/TabStripPopup';

/** The window may retain hidden headers; each header can cancel only its own request. */
export class TabHoverController {
  private timer?:       number;
  private shownId?:     string;
  private shownTabId?:  string;
  private lastShownId?: string;

  constructor(
    private readonly clock: Pick<Window, 'setTimeout' | 'clearTimeout'>,
    private readonly show: (request: TabHoverRequest) => void,
    private readonly hide: (id: string, force?: boolean) => void,
  ) {}

  get activeId(): string | undefined {
    return this.shownId;
  }

  get activeTabId(): string | undefined {
    return this.shownTabId;
  }

  schedule(readVisibleRequest: () => TabHoverRequest | undefined, tabId?: string): void {
    // Re-entering the same tab whose hover card is already visible (or being edited) must not
    // dismiss or rebuild the open card.
    if (tabId !== undefined && this.shownId !== undefined && this.shownTabId === tabId) {
      this.cancelPending();
      return;
    }
    this.cancel(false);
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      const request = readVisibleRequest();

      if (!request) return;
      this.shownId = request.id;
      this.shownTabId = tabId ?? request.tabId;
      this.lastShownId = request.id;
      this.show(request);
    }, 350);
  }

  /** Cancel only an unshown pre-hover delay so a visible interactive card stays open while moving pointer onto it. */
  cancelPending(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  cancel(force = false): void {
    this.cancelPending();
    if (force) {
      const targetId = this.shownId ?? this.lastShownId;

      if (targetId !== undefined) this.hide(targetId, true);
      this.shownId = undefined;
      this.shownTabId = undefined;
      this.lastShownId = undefined;
      return;
    }
    if (this.shownId !== undefined) {
      this.lastShownId = this.shownId;
      this.hide(this.shownId);
    }
    this.shownId = undefined;
    this.shownTabId = undefined;
  }
}
