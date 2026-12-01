// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskTranscriptLogItem } from './AgentTaskTranscriptLogSource';
import type { AgentTaskTranscriptEntry, AgentTaskTranscriptSortKey } from './AgentTaskTranscriptTypes';

export interface AgentTaskTranscriptLogStream {
  /** Exclusive byte bound this scan started from. */
  readonly end: number;
  readonly hasMore?: boolean;
  readonly resumeOffset?: number;
  next(): Promise<AgentTaskTranscriptLogItem | null>;
}

/** Where the next older page resumes: a byte offset into the log and a key into saved records. */
export interface AgentTaskTranscriptMergePosition {
  logOffset: number | null;
  record: AgentTaskTranscriptSortKey | null;
}

/**
 * Merges the newest-first log stream with saved records (check-ins, steering, result) one page at
 * a time. Consumes exactly `limit` entries plus one lookahead, so a page never scans the whole log.
 * The log keeps its file order; records are interleaved by time. Because each page resumes from
 * the exact merge position, pages never duplicate or skip an entry even when logged clocks skew.
 */
export class AgentTaskTranscriptTimelineMerger {
  constructor(private readonly limit: number) {}

  async page(records: AgentTaskTranscriptEntry[], position: AgentTaskTranscriptMergePosition, log: AgentTaskTranscriptLogStream | null): Promise<{
    entries: AgentTaskTranscriptEntry[];
    older: AgentTaskTranscriptMergePosition | null;
  }> {
    const pending = records
      .map(entry => ({ entry, key: this.key(entry) }))
      .filter(item => !position.record || this.compare(item.key, position.record) < 0)
      .sort((left, right) => this.compare(right.key, left.key));
    const taken: AgentTaskTranscriptEntry[] = [];
    let recordIndex = 0;
    let lastLogOffset: number | null = null;
    let lastRecord: AgentTaskTranscriptSortKey | null = null;
    let logHead = log ? await log.next() : null;

    while (taken.length < this.limit && (logHead || recordIndex < pending.length)) {
      const record = pending[recordIndex];
      if (logHead && (!record || this.logIsNewer(logHead, record.key))) {
        taken.push(await logHead.build());
        lastLogOffset = logHead.offset;
        logHead = await log!.next();
      } else {
        taken.push(record.entry);
        lastRecord = record.key;
        recordIndex++;
      }
    }

    const hasOlder = Boolean(logHead) || recordIndex < pending.length || Boolean(log?.hasMore);
    return {
      entries: taken.reverse(),
      older: hasOlder
        ? { logOffset: lastLogOffset ?? (log?.hasMore ? log.resumeOffset : log?.end) ?? position.logOffset, record: lastRecord ?? position.record }
        : null,
    };
  }

  /** A log line with no usable time stays next to its neighbours instead of jumping to the epoch. */
  private logIsNewer(item: AgentTaskTranscriptLogItem, record: AgentTaskTranscriptSortKey): boolean {
    return item.order === null || item.order > record.timestamp;
  }

  private key(entry: AgentTaskTranscriptEntry): AgentTaskTranscriptSortKey {
    const parsed = Date.parse(entry.ts);
    return { timestamp: Number.isFinite(parsed) ? parsed : 0, id: entry.id };
  }

  private compare(left: AgentTaskTranscriptSortKey, right: AgentTaskTranscriptSortKey): number {
    if (left.timestamp !== right.timestamp) return left.timestamp - right.timestamp;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  }
}
