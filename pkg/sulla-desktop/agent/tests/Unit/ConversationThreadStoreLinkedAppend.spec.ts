// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { appendThreadMessagesWith, type Queryable } from '@pkg/agent/database/models/ConversationThreadStore';

type Header = { id: string; threadId: string; backendThreadId?: string; source?: string; deleted?: boolean };
type Stored = { id: string; conversationId: string; producerId: string | null; position: number; createdAt: Date; payload: any };

class LinkedHistoryDb implements Queryable {
  readonly rows: Stored[] = [];
  constructor(readonly headers: Header[]) {}

  async query(text: string, params: any[] = []): Promise<{ rows: any[]; rowCount?: number }> {
    if (text.includes("thread_state->'thread'->>'backendThreadId' = $1")) {
      return { rows: this.headers
        .filter(h => h.backendThreadId === params[0] && !h.deleted && h.source !== 'thread-placeholder')
        .map(h => ({ id: h.id, local_thread_id: h.threadId })) };
    }
    if (text.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (text.includes('SELECT id, position FROM conversation_messages')) {
      const [conversationId, id, producerId] = params;
      const row = this.rows.find(r => r.conversationId === conversationId && (r.id === id || (producerId && r.producerId === producerId)));
      return { rows: row ? [{ id: row.id, position: row.position }] : [] };
    }
    if (text.includes('SELECT COALESCE(') && text.includes('created_at > $2')) {
      const [conversationId, createdAt] = params as [string, Date];
      const later = this.rows.filter(r => r.conversationId === conversationId && r.createdAt > createdAt).sort((a, b) => a.position - b.position)[0];
      const tail = this.rows.filter(r => r.conversationId === conversationId).reduce((max, r) => Math.max(max, r.position + 1), 0);
      return { rows: [{ position: later?.position ?? tail }] };
    }
    if (text.includes('UPDATE conversation_messages SET position = position + 1')) {
      const [conversationId, position] = params;
      this.rows.filter(r => r.conversationId === conversationId && r.position >= position).forEach(r => r.position++);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('INSERT INTO conversation_messages') && text.includes('VALUES (')) {
      // $14 position, $15 meta, $16 tags, $17 payload, $18 created_at (see appendThreadMessagesWith INSERT).
      const [id, conversationId, producerId, , , , , , , , , , , position, , , payload, createdAt] = params;
      this.rows.push({ id, conversationId, producerId, position, payload: JSON.parse(payload), createdAt });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('UPDATE conversation_messages SET') && text.includes('producer_id = COALESCE')) {
      const [conversationId, id, producerId, , , , , , , , , , , , payload] = params;
      const row = this.rows.find(r => r.conversationId === conversationId && r.id === id)!;
      const next = JSON.parse(payload);
      const changed = JSON.stringify(row.payload) !== JSON.stringify(next) || row.producerId !== producerId;
      row.payload = next; row.producerId ||= producerId;
      return { rows: [], rowCount: changed ? 1 : 0 };
    }
    // refreshHeader bookkeeping does not affect the observable transcript.
    return { rows: [], rowCount: 0 };
  }
}

const message = (id: string, createdAt: number, text: string, producerId?: string) => ({
  id, kind: 'sulla', createdAt, text, ...(producerId ? { metadata: { inputProducerId: producerId } } : {}),
});

describe('closed-chat linked history append', () => {
  // Story: Jonathon's closed chat stores heartbeat cards and agent replies under its linked tab, in order, once each
  // Asked: 2026-12-09 · Source: ACCEPTANCE-chat-history-gap.md S1
  // Catches: background rows being lost, duplicated, or appended after later renderer-owned rows
  it('inserts closed-chat rows into chronological position and upserts a repeated frame', async() => {
    const db = new LinkedHistoryDb([{ id: 'tab_Y', threadId: 't_local', backendThreadId: 'thread_X' }]);
    await appendThreadMessagesWith(db, 'thread_X', [message('later', 300, 'Later reply')]);
    await appendThreadMessagesWith(db, 'thread_X', [message('beat', 100, 'Heartbeat'), message('reply', 200, 'Agent reply', 'producer-1')]);
    await appendThreadMessagesWith(db, 'thread_X', [message('reply', 200, 'Agent reply complete', 'producer-1')]);

    expect(db.rows.sort((a, b) => a.position - b.position).map(row => [row.id, row.payload.text])).toEqual([
      ['t_local:beat', 'Heartbeat'], ['t_local:reply', 'Agent reply complete'], ['t_local:later', 'Later reply'],
    ]);
  });

  // Story: Jonathon's two tabs linked to one backend thread each receive one row while renderer replay stays idempotent
  // Asked: 2026-12-09 · Source: ACCEPTANCE-chat-history-gap.md S3
  // Catches: one tab missing a turn or repeated backend/renderer writes creating duplicates
  it('writes one independently-namespaced row to every linked tab', async() => {
    const db = new LinkedHistoryDb([
      { id: 'tab_A', threadId: 'local_A', backendThreadId: 'thread_X' },
      { id: 'tab_B', threadId: 'local_B', backendThreadId: 'thread_X' },
    ]);
    const reply = message('same', 200, 'Done', 'reply-producer');
    await appendThreadMessagesWith(db, 'thread_X', [reply]);
    await appendThreadMessagesWith(db, 'thread_X', [reply]);

    expect(db.rows.map(row => [row.conversationId, row.id])).toEqual([
      ['tab_A', 'local_A:same'], ['tab_B', 'local_B:same'],
    ]);
  });

  // Story: Jonathon's backend thread resolves only to live linked tab headers; placeholders and missing links are never written
  // Asked: 2026-12-09 · Source: ACCEPTANCE-chat-history-gap.md S4
  // Story: Backend-thread lookups return the same live linked tab rows after the expression index is added
  // Asked: 2026-12-10 · Source: DB-HOT-PATHS-BRIEF.md S3 / ACCEPTANCE-db-hot-paths.md
  // Catches: a placeholder/deleted row returned, a live linked row missed, or a background turn written to the wrong header
  it('targets the linked tab only and does nothing for placeholders or no link', async() => {
    const db = new LinkedHistoryDb([
      { id: 'thread_X', threadId: 'thread_X' },
      { id: 'placeholder', threadId: 'thread_X', backendThreadId: 'thread_X', source: 'thread-placeholder' },
      { id: 'tab_Y', threadId: 't_local', backendThreadId: 'thread_X' },
    ]);
    expect(await appendThreadMessagesWith(db, 'thread_X', [message('reply', 100, 'Done')])).toBe('tab_Y');
    expect(db.rows.map(row => row.conversationId)).toEqual(['tab_Y']);

    const unlinked = new LinkedHistoryDb([{ id: 'thread_X', threadId: 'thread_X' }]);
    expect(await appendThreadMessagesWith(unlinked, 'thread_X', [message('reply', 100, 'Done')])).toBeNull();
    expect(unlinked.rows).toEqual([]);
  });
});
