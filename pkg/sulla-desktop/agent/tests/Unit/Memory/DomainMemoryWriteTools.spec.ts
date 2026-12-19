// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// The real tool responder, MultiDomainMemoryService, validator and both repositories run on a disposable
// in-process Postgres (PGlite) holding the real domain-memory tables. Fixtures are synthetic.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { up as up0193 } from '../../../database/migrations/0193_create_multi_domain_observation_storage';
import { MultiDomainObservationReadRepository } from '../../../database/repositories/MultiDomainObservationReadRepository';
import { MultiDomainObservationRepository } from '../../../database/repositories/MultiDomainObservationRepository';
import { MultiDomainMemoryService } from '../../../memory/MultiDomainMemoryService';
import { MultiDomainObservationValidator } from '../../../memory/MultiDomainObservationValidator';
import { DomainMemoryWriteLedger } from '../../../memory/writers/DomainMemoryWriteLedger';
import { DomainMemoryToolResponder, type DomainMemoryWriteReporter } from '../../../tools/domainmemory/DomainMemoryToolResponder';

const WRITER = 'agent:memory-writer-human';

describe('domain memory writes through the tool layer', { timeout: 60_000 }, () => {
  let db: PGlite;
  let memory: MultiDomainMemoryService;
  let ledger: DomainMemoryWriteLedger;
  let responder: DomainMemoryToolResponder;
  let reports: { threadId: string | null }[];

  // One in-process Postgres for the file (starting one is the slow part); tables are emptied before each test.
  beforeAll(async() => {
    db = new PGlite();
    await db.exec(up0193);
  }, 120_000);

  afterAll(async() => {
    await db.close();
  });

  beforeEach(async() => {
    await db.exec('TRUNCATE multi_domain_observation_evidence, multi_domain_observation_revisions, multi_domain_observations, multi_domain_observation_bookmarks');
    const writes = new MultiDomainObservationRepository({
      transaction: cb => db.transaction(tx => cb({ query: (sql: string, params?: unknown[]) => tx.query(sql, params as any[]) } as never)),
    });
    const reads = new MultiDomainObservationReadRepository({ query: async(sql, params) => (await db.query(sql, params as any[])).rows as any });
    memory = new MultiDomainMemoryService(new MultiDomainObservationValidator(), writes, reads);
    ledger = new DomainMemoryWriteLedger();
    reports = [];
    const reporter: DomainMemoryWriteReporter = {
      async report(outcome, threadId) {
        ledger.record(outcome);
        reports.push({ threadId });
      },
    };
    responder = new DomainMemoryToolResponder(reporter);
  });

  const addInput = (overrides: Record<string, unknown> = {}) => ({
    domain: 'human', content: 'Jonathon prefers short replies.', level: 'fact', basis: 'He said so.',
    source_thread_id: 'thread-1', source_conversation_id: 'conv-1', from_seq: 3, to_seq: 4, evidence: 'User: keep replies short.',
    ...overrides,
  });

  const add = (raw: Record<string, unknown>) => responder.runWrite('add domain memory', raw, id => memory.domainOf(id), () => memory.add(raw, WRITER));

  // Story: A durable fact stated in a conversation turn becomes a stored, searchable memory with its source thread, seq range and level
  // Asked: 2026-12-15 · Source: Product Owner chat, FEATURE-multi-domain-memory.md Revision 4
  // Catches: a stated fact that is not stored, not findable, or stored without its provenance
  it('stores a stated fact so a later search finds it with source thread, seq range and level', async() => {
    const response = await add(addInput());
    expect(response.successBoolean).toBe(true);

    const found = await memory.search({ domains: ['human'], query: 'short replies' });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      domain: 'human', status: 'active', isCurrent: true, level: 'fact', content: 'Jonathon prefers short replies.',
      provenance: { sourceThreadId: 'thread-1', sourceConversationId: 'conv-1', fromSeq: '3', toSeq: '4' },
    });
    expect(ledger.since(0, 'human', 'conv-1')).toMatchObject({ attempted: 1, succeeded: 1, lastFailed: false });

    // The writer retrying the same range with the same sentence does not store it twice.
    const retry = await add(addInput());
    expect(retry.successBoolean).toBe(true);
    expect((await memory.list({ domains: ['human'] }))).toHaveLength(1);
  });

  // Story: A refused domain write is visible (reported with domain and code), never reported as saved
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md (errors never swallowed)
  // Catches: a refused write that leaves no trace so the writer bookmarks unsaved material
  it('reports a refused write as failed with its domain and code, and stores nothing', async() => {
    const bad = await add(addInput({ content: 'Two sentences. Not allowed.' }));
    expect(bad.successBoolean).toBe(false);
    expect(await memory.list({ domains: ['human'] })).toHaveLength(0);
    expect(ledger.since(0, 'human', 'conv-1')).toMatchObject({ attempted: 1, failed: 1, lastFailed: true, lastCode: 'statement_not_standalone' });

    // A supersede on a stale revision is refused; the domain is resolved from the stored observation.
    const created = JSON.parse((await add(addInput())).responseString);
    const observationId = created.record.observationId as string;
    const cursor = ledger.cursor();
    const stale = { observation_id: observationId, revision_id: '00000000-0000-4000-8000-000000000000', content: 'He now prefers long replies.', level: 'fact',
      reason: 'changed his mind', source_thread_id: 'thread-1', source_conversation_id: 'conv-1', from_seq: 5, to_seq: 6, evidence: 'User: long please.' };
    const refused = await responder.runWrite('supersede domain memory', stale, id => memory.domainOf(id), () => memory.supersede(stale, WRITER));
    expect(refused.successBoolean).toBe(false);
    expect(ledger.since(cursor, 'human', 'conv-1')).toMatchObject({ failed: 1, lastFailed: true, lastCode: 'revision_conflict' });
    expect((await memory.search({ domains: ['human'], query: 'short replies' }))[0].content).toBe('Jonathon prefers short replies.');
  });

  // Story: A tool call rejected by its input schema before it runs is still reported as a failed write
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md (errors never swallowed)
  // Catches: a malformed write call that the writer cannot see, so its range is bookmarked as saved
  it('reports schema-rejected input as a failed write for the right domain and conversation', async() => {
    await responder.reportRejectedInput('add domain memory', JSON.stringify({ domain: 'world', source_conversation_id: 'conv-9', source_thread_id: 't9' }), id => memory.domainOf(id));
    expect(ledger.since(0, 'world', 'conv-9')).toMatchObject({ failed: 1, lastFailed: true, lastCode: 'invalid_tool_input' });
    expect(reports[0].threadId).toBe('t9');
  });
});
