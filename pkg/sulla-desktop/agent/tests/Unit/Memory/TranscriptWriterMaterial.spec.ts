// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// The real DomainWriterMaterialRepository, TranscriptWriterMaterialRepository and TranscriptMaterialEventMapper run
// on a disposable in-process Postgres (PGlite) holding the real agent transcript tables. Fixtures are synthetic.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { DomainWriterMaterialRepository } from '../../../app/Repositories/DomainWriterMaterialRepository';
import { up as up0183 } from '../../../database/migrations/0183_agent_transcript_messages';

const JOB = 'job-thread-1';
const WRITER_THREAD = 'memory-writer:human:1000';

describe('writer material from a job thread transcript', { timeout: 60_000 }, () => {
  let db: PGlite;
  let repository: DomainWriterMaterialRepository;
  let offset = 0;

  beforeAll(async() => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE conversation_history (id text PRIMARY KEY, thread_id text, type text, source text, thread_state jsonb, deleted_at timestamptz);
      CREATE TABLE conversation_messages (id text PRIMARY KEY, conversation_id text NOT NULL, seq bigint NOT NULL, role text NOT NULL,
        kind text, content text, tool_name text, meta jsonb, deleted_at timestamptz);
    `);
    await db.exec(up0183);
    repository = new DomainWriterMaterialRepository({ query: async(sql, params) => (await db.query(sql, params as any[])).rows as any });
  }, 120_000);

  afterAll(async() => {
    await db.close();
  });

  beforeEach(async() => {
    await db.exec('TRUNCATE conversation_history, conversation_messages, agent_transcript_messages, agent_transcript_cursors');
    offset = 0;
  });

  async function event(threadId: string, eventType: string, role: string | null, rawEvent: Record<string, unknown>): Promise<void> {
    offset++;
    await db.query(`
      INSERT INTO agent_transcript_messages (thread_id, file_identity, source_offset, line_sha256, event_type, role, agent_id, raw_event, raw_line)
      VALUES ($1, 'file-1', $2, 'x', $3, $4, 'synthetic-agent', $5::jsonb, 'x')`, [threadId, offset, eventType, role, JSON.stringify(rawEvent)]);
  }

  const readAll = async(key: string) => repository.messagesAfter(key, '0', 100);

  // Story: What a sub-agent or worker did in a job thread is reviewed by the memory writers, so durable facts from background work are remembered
  // Asked: 2026-12-15 · Source: Coding Manager brief, epic memory-migration-writer-proof (writers read job-thread transcripts)
  // Catches: job-thread work being invisible to the writers (no conversation_messages) so its facts are never stored
  it('reads a job thread from its transcript: messages, tool calls and CLI turns, oldest first, from the bookmark on', async() => {
    await event(JOB, 'message', 'user', { type: 'message', role: 'user', content: 'The deploy key rotates monthly.' });
    await event(JOB, 'message', 'assistant', { type: 'message', role: 'assistant', content: 'Noted, monthly rotation.' });
    await event(JOB, 'tool_call', null, { type: 'tool_call', toolName: 'list_files', args: { path: '/srv' }, result: { files: 2 } });
    await event(JOB, 'cli_event', null, { type: 'cli_event', event: { type: 'assistant', message: { content: [
      { type: 'thinking', thinking: 'private chain of thought' }, { type: 'text', text: 'Rotation confirmed.' },
    ] } } });
    await event(JOB, 'llm_call', null, { type: 'llm_call', note: 'not material' });

    const sources = await repository.conversationsForThread(JOB);
    expect(sources).toEqual([{ conversationId: `transcript:${ JOB }`, agentId: 'synthetic-agent', source: 'transcript' }]);

    const messages = await readAll(sources[0].conversationId);
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(messages[0].content).toBe('The deploy key rotates monthly.');
    expect(messages[2].content).toContain('[tool call list_files]');
    expect(messages[2].content).toContain('[tool result list_files]');
    expect(messages[3].content).toBe('Rotation confirmed.'); // thinking is never material
    const seqs = messages.map(m => BigInt(m.seq));
    expect(seqs).toEqual([...seqs].sort((a, b) => Number(a - b)));

    // Only rows past the bookmark come back.
    const after = await repository.messagesAfter(sources[0].conversationId, messages[1].seq, 100);
    expect(after.map(m => m.seq)).toEqual([messages[2].seq, messages[3].seq]);
  });

  // Story: What a sub-agent or worker did in a job thread is reviewed by the memory writers, so durable facts from background work are remembered
  // Asked: 2026-12-21 · Source: live writer log (255 spawn-agent threads postponed as awaiting_material, 0 reviewed), epic memory-migration-writer-proof
  // Catches: the graph run header every agent run gets (type 'graph', no source, no messages) being mistaken for a tab, so the transcript is never read
  it('reads a job thread from its transcript even when it has a graph run header', async() => {
    await db.query(`INSERT INTO conversation_history (id, thread_id, type, source) VALUES ($1, $1, 'graph', NULL)`, [JOB]);
    await event(JOB, 'message', 'user', { type: 'message', role: 'user', content: 'The staging DB lives on port 5433.' });

    const sources = await repository.conversationsForThread(JOB);
    expect(sources).toEqual([{ conversationId: `transcript:${ JOB }`, agentId: 'synthetic-agent', source: 'transcript' }]);
    expect((await readAll(sources[0].conversationId)).map(m => m.content)).toEqual(['The staging DB lives on port 5433.']);

    // A real tab (type chat) whose messages are not persisted yet stays a tab, so it is never reviewed under two bookmark keys.
    await db.query(`INSERT INTO conversation_history (id, thread_id, type) VALUES ('conv-new-tab', 'new-tab-thread', 'chat')`);
    await event('new-tab-thread', 'message', 'user', { type: 'message', role: 'user', content: 'transcript copy that must not be used' });
    expect(await repository.conversationsForThread('new-tab-thread')).toEqual([{ conversationId: 'conv-new-tab', agentId: null, source: 'conversation' }]);
  });

  // Story: Crypto-wallet data never reaches a memory writer
  // Asked: 2026-12-15 · Source: standing rule (wallet data is sealed), epic memory-migration-writer-proof
  // Catches: a wallet tool call, its result or arguments being handed to a writer as memory material
  it('never lets wallet-sealed tool calls or their results reach writer material', async() => {
    await event(JOB, 'message', 'user', { type: 'message', role: 'user', content: 'Check the balance then note the budget is 40.' });
    await event(JOB, 'tool_call', null, { type: 'tool_call', toolName: 'crypto_wallet_balance', args: { account: 'ACCT-SECRET' }, result: { balance: 'BALANCE-12345' } });
    await event(JOB, 'cli_event', null, { type: 'cli_event', event: { type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'tu-1', name: 'mcp__wallet__send', input: { to: 'ADDR-SECRET' } },
    ] } } });
    await event(JOB, 'cli_event', null, { type: 'cli_event', event: { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tu-1', content: 'SENT-TX-98765' },
    ] } } });
    await event(JOB, 'tool_call', null, { type: 'tool_call', toolName: 'list_files', args: {}, result: 'ok' });

    const [source] = await repository.conversationsForThread(JOB);
    const text = (await readAll(source.conversationId)).map(m => m.content ?? '').join('\n');
    for (const secret of ['ACCT-SECRET', 'BALANCE-12345', 'ADDR-SECRET', 'SENT-TX-98765', 'crypto_wallet_balance']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('budget is 40');
    expect(text).toContain('[tool call list_files]'); // ordinary tools still come through
  });

  // Story: The memory writers' own threads are never reviewed as material (no feedback loop)
  // Asked: 2026-12-15 · Source: Coding Manager brief, epic memory-migration-writer-proof
  // Catches: a writer reviewing its own transcript and writing memory about its own memory writes
  it('excludes memory-writer threads from material', async() => {
    await event(WRITER_THREAD, 'message', 'user', { type: 'message', role: 'user', content: 'Review this range.' });

    expect(await repository.conversationsForThread(WRITER_THREAD)).toEqual([]);
    expect(await readAll(`transcript:${ WRITER_THREAD }`)).toEqual([]);
  });

  // Story: A tab conversation is still reviewed from its saved messages; a thread with nothing readable yields no source
  // Asked: 2026-12-15 · Source: Coding Manager brief, epic memory-migration-writer-proof
  // Catches: tab chats switching to transcript reads, or an empty thread inventing material
  it('keeps reading tab threads from conversation messages and reports no source when there is nothing', async() => {
    await db.query(`INSERT INTO conversation_history (id, thread_id, thread_state) VALUES ('conv-tab', 'tab-thread', '{"thread":{"agentId":"synthetic-agent"}}')`);
    await db.query(`INSERT INTO conversation_messages (id, conversation_id, seq, role, content) VALUES ('m1', 'conv-tab', 1, 'user', 'I prefer short replies.')`);
    await event('tab-thread', 'message', 'user', { type: 'message', role: 'user', content: 'transcript copy that must not be used' });

    const sources = await repository.conversationsForThread('tab-thread');
    expect(sources).toEqual([{ conversationId: 'conv-tab', agentId: 'synthetic-agent', source: 'conversation' }]);
    expect((await readAll('conv-tab')).map(m => m.content)).toEqual(['I prefer short replies.']);

    expect(await repository.conversationsForThread('thread-with-nothing')).toEqual([]);
  });
});
