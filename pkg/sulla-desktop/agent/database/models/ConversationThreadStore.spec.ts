// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { saveThreadStateWith, type Queryable } from './ConversationThreadStore';

class MemoryConversationDb implements Queryable {
  readonly messages = new Map<string, { id: string; position: number; payload: unknown }>();

  async query(text: string, params: any[] = []): Promise<{ rows: any[]; rowCount?: number | null }> {
    if (text.includes('FROM conversation_history') && text.includes('LIMIT 1')) return { rows: [{ id: 'thread-a' }] };
    if (text.includes('SELECT id, position FROM conversation_messages')) {
      return { rows: [...this.messages.values()].map(({ id, position }) => ({ id, position })) };
    }
    if (text.includes('INSERT INTO conversation_messages')) {
      for (const row of JSON.parse(params[0])) this.messages.set(row.id, row);
    }
    return { rows: [] };
  }
}

const stateWith = (messages: any[]) => ({ thread: { id: 'thread-a', title: 'Chat', messages } });

describe('ConversationThreadStore bounded-window persistence', () => {
  it('merges a bounded save without deleting older durable messages or moving existing positions', async() => {
    // risk: permanent loss of chat history when a renderer window is saved
    const db = new MemoryConversationDb();
    await saveThreadStateWith(db, 'thread-a', stateWith([
      { id: 'old', kind: 'user', text: 'earlier' },
      { id: 'recent', kind: 'sulla', text: 'current answer' },
    ]) as any);
    const oldPosition = db.messages.get('thread-a:old')?.position;

    await saveThreadStateWith(db, 'thread-a', stateWith([
      { id: 'recent', kind: 'sulla', text: 'current answer updated' },
      { id: 'new', kind: 'user', text: 'next question' },
    ]) as any);

    expect(db.messages.has('thread-a:old')).toBe(true);
    expect(db.messages.get('thread-a:old')?.position).toBe(oldPosition);
    expect(db.messages.get('thread-a:recent')?.payload).toMatchObject({ text: 'current answer updated' });
    expect(db.messages.has('thread-a:new')).toBe(true);
  });
});

describe('ConversationThreadStore late heartbeat ordering', () => {
  // Story: Jonathon reloads a chat and sees the heartbeat marker before the replies it triggered
  // Asked: 2026-12-22 · Source: heartbeat-replies-standard/BUG.md H2
  // Catches: a heartbeat persisted after its replies being appended at the tail instead of inserted by created_at
  it('inserts a late heartbeat at the first later reply position and shifts the reply tail', async() => {
    const calls: Array<{ text: string; params: any[] }> = [];
    const db: Queryable = { query: async(text, params = []) => {
      calls.push({ text, params });
      if (text.includes("thread_state->'thread'->>'id' AS local_thread_id")) {
        return { rows: [{ id: 'thread-a', local_thread_id: 'thread-a' }] };
      }
      if (text.includes('FROM conversation_history') && text.includes('LIMIT 1')) return { rows: [{ id: 'thread-a' }] };
      if (text.includes('SELECT id, position FROM conversation_messages')) return { rows: [] };
      if (text.includes('SELECT id, position, producer_id, meta')) return { rows: [] };
      if (text.includes('SELECT COALESCE(') && text.includes('created_at >')) return { rows: [{ position: 3 }] };
      return { rows: [], rowCount: 1 };
    } };
    const { appendThreadMessagesWith } = await import('./ConversationThreadStore');

    await appendThreadMessagesWith(db, 'thread-a', [{
      id: 'heartbeat:thread-a:100', kind: 'heartbeat', createdAt: 100,
      intervalMinutes: 5, text: 'Continue.',
    }] as any);

    const shift = calls.find(call => call.text.includes('SET position = position + 1'));
    const insert = calls.find(call => call.text.includes('INSERT INTO conversation_messages'));
    expect(shift?.params).toEqual(['thread-a', 3]);
    expect(insert?.params[13]).toBe(3);
    expect(insert?.params[16]).toEqual(new Date(100));
  });
});

describe('ConversationThreadStore older-page reads', () => {
  it('returns a bounded page before the anchor in ascending position order', async() => {
    // risk: data accuracy — scroll-up must show the exact immediately preceding transcript slice
    const seen: any[] = [];
    const db: Queryable = { query: async(text, params = []) => {
      seen.push({ text, params });
      if (text.includes('AND (m.id = $2 OR m.id = $3')) {
        return { rows: [{ id: 'thread-a:m5', position: 5, seq: '5' }] };
      }
      if (text.includes('SELECT m.id, m.position') && text.includes('ORDER BY m.position DESC')) {
        return { rows: [
          { id: 'thread-a:m4', position: 4, seq: '4', payload: { id: 'm4' } },
          { id: 'thread-a:m3', position: 3, seq: '3', payload: { id: 'm3' } },
        ] };
      }
      return { rows: [{ id: 'thread-a' }] };
    } };
    const { loadMessagesBeforeWith } = await import('./ConversationThreadStore');
    const rows = await loadMessagesBeforeWith(db, 'thread-a', 'm5', 2);
    expect(rows.map(row => row.id)).toEqual(['m3', 'm4']);
    const page = seen.find(q => q.text.includes('ORDER BY m.position DESC'));
    expect(page?.params[1]).toBe(5);
    expect(page?.params[3]).toBe(3); // requested two rows plus one has-more sentinel
  });
});

describe('ConversationThreadStore explicit message deletion', () => {
  it('soft-deletes only the requested durable ids', async() => {
    // risk: data accuracy — retry/regenerate must not resurrect discarded assistant turns
    const calls: Array<{ text: string; params: any[] }> = [];
    const db: Queryable = { query: async(text, params = []) => {
      calls.push({ text, params });
      if (text.includes('FROM conversation_history') && text.includes('LIMIT 1')) return { rows: [{ id: 'thread-a' }] };
      return { rows: [] };
    } };
    const { deleteMessagesWith } = await import('./ConversationThreadStore');
    await deleteMessagesWith(db, 'thread-a', ['answer-1']);
    const deletion = calls.find(call => call.text.includes('UPDATE conversation_messages'));
    expect(deletion?.params).toEqual(['thread-a', ['thread-a:answer-1']]);
  });
});
