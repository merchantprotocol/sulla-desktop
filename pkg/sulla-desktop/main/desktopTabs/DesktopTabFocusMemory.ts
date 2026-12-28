// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface DesktopTabFocusRecord {
  /** The tab the human had active before the first agent focus; null when none was active. */
  humanTabId:   string | null;
  /** The agent that last focused a tab. */
  holderId:     string;
  /** The tab that agent brought to the front. */
  agentTabId:   string;
  rememberedAt: number;
}

/**
 * Remembers the human's active tab across a run of agent focusing so
 * restore_active_tab can put their screen back. Only the first agent focus
 * records the human's tab; later focuses update who holds the front and which
 * tab it shows, never the remembered human tab.
 */
export class DesktopTabFocusMemory {
  private record: DesktopTabFocusRecord | null = null;

  noteAgentFocus(currentActiveTabId: string | null, holderId: string, agentTabId: string, now: number): DesktopTabFocusRecord {
    this.record = this.record
      ? { ...this.record, holderId, agentTabId }
      : { humanTabId: currentActiveTabId, holderId, agentTabId, rememberedAt: now };
    return { ...this.record };
  }

  current(): DesktopTabFocusRecord | null {
    return this.record ? { ...this.record } : null;
  }

  /** Forget a tab that closed: an agent tab that is gone no longer holds the front. */
  forgetTab(tabId: string): void {
    if (!this.record) return;
    if (this.record.humanTabId === tabId) this.record = { ...this.record, humanTabId: null };
  }

  clear(): void {
    this.record = null;
  }
}
