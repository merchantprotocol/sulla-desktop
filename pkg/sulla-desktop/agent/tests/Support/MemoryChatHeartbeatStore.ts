// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import type { ChatHeartbeatRecord, ChatHeartbeatRecordStore } from '@pkg/agent/app/Repositories/ChatHeartbeatRepository';

export class MemoryChatHeartbeatStore implements ChatHeartbeatRecordStore {
  private readonly records = new Map<string, ChatHeartbeatRecord>();
  failWrites = false;

  async all(): Promise<ChatHeartbeatRecord[]> { return [...this.records.values()].map(state => structuredClone(state)) }

  async save(state: ChatHeartbeatRecord): Promise<void> {
    if (this.failWrites) throw new Error('Storage unavailable');
    if ((this.records.get(state.threadId)?.revision ?? 0) + 1 !== state.revision) throw new Error('Unexpected revision');
    this.records.set(state.threadId, structuredClone(state));
  }
}
