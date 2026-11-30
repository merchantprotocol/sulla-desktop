// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskTranscriptEntry, AgentTaskTranscriptSortKey } from './AgentTaskTranscriptTypes';

interface WindowEntry {
  entry: AgentTaskTranscriptEntry;
  key: AgentTaskTranscriptSortKey;
}

/** Holds only the newest page plus one lookahead while multiple transcript sources are merged. */
export class AgentTaskTranscriptPageWindow {
  private readonly items: WindowEntry[] = [];

  constructor(private readonly limit: number, private readonly before?: AgentTaskTranscriptSortKey) {}

  get hasOlder(): boolean { return this.items.length > this.limit }

  get visibleEntries(): AgentTaskTranscriptEntry[] {
    const visible = this.hasOlder ? this.items.slice(this.items.length - this.limit) : this.items;
    return visible.map(item => item.entry);
  }

  get oldestVisibleKey(): AgentTaskTranscriptSortKey | null {
    if (!this.hasOlder) return null;
    const oldest = this.items[this.items.length - this.limit];
    return oldest ? { ...oldest.key } : null;
  }

  add(entry: AgentTaskTranscriptEntry): void {
    const key = { timestamp: this.timestampOrder(entry.ts), id: entry.id };
    if (this.before && this.compare(key, this.before) >= 0) return;
    let low = 0;
    let high = this.items.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.compare(this.items[middle].key, key) <= 0) low = middle + 1;
      else high = middle;
    }
    this.items.splice(low, 0, { entry, key });
    if (this.items.length > this.limit + 1) this.items.shift();
  }

  markBrief(entryId: string | undefined): void {
    if (!entryId) return;
    const entry = this.items.find(item => item.entry.id === entryId)?.entry;
    if (entry?.kind === 'user') entry.kind = 'brief';
  }

  private compare(left: AgentTaskTranscriptSortKey, right: AgentTaskTranscriptSortKey): number {
    if (left.timestamp !== right.timestamp) return left.timestamp - right.timestamp;
    return left.id.localeCompare(right.id);
  }

  private timestampOrder(ts: string): number {
    if (/^-?\d+(?:\.\d+)?$/.test(ts)) return Number(ts);
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : 0;
  }
}
