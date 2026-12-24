// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Chips saved by older builds may hold a full query URL and a URL-like title.
// These tests write such a legacy chip straight into the real conversation
// tables (in-process PostgreSQL) and read it back through the store's own load
// paths, which must hand the renderer only the sanitized record.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { loadMessagesBeforeWith, loadThreadStateWith, saveThreadStateWith, type Queryable } from '../../../database/models/ConversationThreadStore';
import { ChatPaneReferenceFactory } from '@pkg/shared/chatPaneReference';

const SCHEMA = `
  CREATE TABLE conversation_history (
    id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, title TEXT, status TEXT DEFAULT 'active',
    message_count INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now(), last_active_at TIMESTAMPTZ DEFAULT now(),
    pinned BOOLEAN DEFAULT FALSE, hidden BOOLEAN NOT NULL DEFAULT FALSE, source TEXT, last_message_preview TEXT,
    deleted_at TIMESTAMPTZ, thread_state JSONB, tags TEXT[] NOT NULL DEFAULT '{}'
  );
  CREATE TABLE conversation_messages (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversation_history(id) ON DELETE CASCADE,
    seq BIGINT GENERATED ALWAYS AS IDENTITY, role TEXT NOT NULL, content TEXT, tool_calls JSONB, tool_call_id TEXT,
    tool_name TEXT, tool_result JSONB, parts JSONB, model TEXT, status TEXT, routed_to TEXT, source TEXT, contractor_id TEXT,
    meta JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ, kind TEXT, turn_id TEXT, position INTEGER, payload JSONB,
    producer_id TEXT, tags TEXT[] NOT NULL DEFAULT '{}'
  );
`;

let pg: PGlite;
const db: Queryable = {
  query: async(text: string, params?: any[]) => {
    const result = await pg.query(text, params ?? []);
    return { rows: result.rows as any[], rowCount: result.affectedRows ?? null };
  },
};

const SECRET = 'SECRET-TOKEN-7731';
const T0 = Date.parse('2026-11-29T18:00:00.000Z');

/** A chip exactly as an older build stored it: full query URL, URL-like title, label carrying the token. */
function legacyChip(toolCallId: string, item: Record<string, unknown>, label = `https://example.com/share/doc?token=${ SECRET }`) {
  return { id: `pane-ref:thread-root:${ toolCallId }`, kind: 'pane_reference', createdAt: T0 + 5, threadId: 'thread-root', toolCallId, item, label, status: 'shown' };
}
const leakyUrlChip = legacyChip('call-legacy', { kind: 'url', url: `https://example.com/share/doc?token=${ SECRET }#k=${ SECRET }`, title: `data:text/plain,${ SECRET }` });
const scriptChip = legacyChip('call-script', { kind: 'url', url: `javascript:alert('${ SECRET }')` });
const user = { id: 'm-user', kind: 'user', createdAt: T0, text: 'Show me the doc' };
const reply = { id: 'm-reply', kind: 'sulla', createdAt: T0 + 10, text: 'Shown.' };

beforeAll(async() => { pg = new PGlite() }, 60_000);
afterAll(async() => { await pg?.close() });
beforeEach(async() => {
  await pg.exec('DROP TABLE IF EXISTS conversation_messages; DROP TABLE IF EXISTS conversation_history;');
  await pg.exec(SCHEMA);
  // The store's own save writes the legacy payloads verbatim, as an older build did.
  await saveThreadStateWith(db, 'ui-root', { thread: { id: 'ui-root', title: 'Chat', backendThreadId: 'thread-root', messages: [user, leakyUrlChip, scriptChip, reply] } } as any);
});

describe('stored chips are sanitized when a chat loads from the database', () => {
  it('rebuilds a legacy chip without its query, fragment or URL-like title, and drops one that no longer parses', async() => {
    // risk: secrets — a token saved by an older build must never come back into the transcript on load.
    const raw = await pg.query(`SELECT payload FROM conversation_messages WHERE id LIKE '%call-legacy'`);
    expect(JSON.stringify(raw.rows)).toContain(SECRET);

    const restored = await loadThreadStateWith(db, 'ui-root');
    const messages = restored!.thread.messages as any[];

    expect(messages.map(message => message.id)).toEqual(['m-user', leakyUrlChip.id, 'm-reply']);
    expect(JSON.stringify(messages)).not.toContain(SECRET);
    expect(messages[1]).toEqual(new ChatPaneReferenceFactory().create({
      threadId: 'thread-root', toolCallId: 'call-legacy', status: 'shown', createdAt: T0 + 5, item: { kind: 'url', url: 'https://example.com/share/doc' },
    }));
    expect(messages[1].label).toBe('example.com/share/doc');
    expect(messages[1].item).toEqual({ kind: 'url', url: 'https://example.com/share/doc' });
    // Ordinary messages are returned untouched.
    expect(messages[0]).toEqual(user);
    expect(messages[2]).toEqual(reply);
  }, 60_000);

  it('sanitizes chips on an older-history page too', async() => {
    // risk: secrets — scrolling up loads older rows through a second path; it must not bypass the sanitizer.
    const page = await loadMessagesBeforeWith(db, 'ui-root', 'm-reply', 50);

    expect(page.map((message: any) => message.id)).toEqual(['m-user', leakyUrlChip.id]);
    expect(JSON.stringify(page)).not.toContain(SECRET);
    expect(page[1].item).toEqual({ kind: 'url', url: 'https://example.com/share/doc' });
  }, 60_000);
});

describe('stored artifact chips are sanitized when a chat loads from the database', () => {
  it('drops data:, javascript: and query-URL titles from artifact chips on load', async() => {
    // risk: secrets — an artifact chip title is saved as its label; a token there must not survive hydration.
    const titles = [`data:text/plain,${ SECRET }`, `javascript:alert('${ SECRET }')`, `https://example.com/cb?token=${ SECRET }`];
    const chips = titles.map((title, index) => legacyChip(`call-art-${ index }`, { kind: 'artifact', artifactId: `art-${ index }`, title }, title));
    await saveThreadStateWith(db, 'ui-art', { thread: { id: 'ui-art', title: 'Chat', backendThreadId: 'thread-root', messages: [user, ...chips] } } as any);
    const raw = await pg.query(`SELECT payload FROM conversation_messages WHERE id LIKE '%call-art-%'`);
    expect(JSON.stringify(raw.rows)).toContain(SECRET);

    const messages = (await loadThreadStateWith(db, 'ui-art'))!.thread.messages as any[];

    expect(messages.map(message => message.id)).toEqual(['m-user', ...chips.map(chip => chip.id)]);
    expect(JSON.stringify(messages)).not.toContain(SECRET);
    messages.slice(1).forEach((chip, index) => {
      expect(chip.label).toBe('Artifact');
      expect(chip.item).toEqual({ kind: 'artifact', artifactId: `art-${ index }` });
    });
  }, 60_000);
});
