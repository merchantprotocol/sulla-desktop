// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Optional, all-or-none transcript provenance for add/supersede domain memory. The real tool responder, service,
// validator, repositories and migrations run on a disposable in-process Postgres (PGlite). Fixtures are synthetic.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MultiDomainObservationRecallProvider } from '../../../app/Providers/MultiDomainObservationRecallProvider';
import { down as down0225, up as up0225 } from '../../../database/migrations/0225_optional_domain_memory_provenance';
import { up as up0193 } from '../../../database/migrations/0193_create_multi_domain_observation_storage';
import { MultiDomainObservationReadRepository } from '../../../database/repositories/MultiDomainObservationReadRepository';
import { MultiDomainObservationRepository } from '../../../database/repositories/MultiDomainObservationRepository';
import { MultiDomainMemoryService } from '../../../memory/MultiDomainMemoryService';
import { MultiDomainObservationValidator } from '../../../memory/MultiDomainObservationValidator';
import { MultiDomainObservationRecallFactory } from '../../../memory/multiDomainRecall/MultiDomainObservationRecallFactory';
import { DomainMemoryToolResponder } from '../../../tools/domainmemory/DomainMemoryToolResponder';
import { domainMemoryToolManifests } from '../../../tools/domainmemory/manifests';

const WRITER = 'agent:test-manual-writer';
const WRITER_THREAD = 'memory-writer:human';
const NIL_REVISION = '00000000-0000-4000-8000-000000000000';

describe('domain memory saves without a transcript', { timeout: 60_000 }, () => {
  let db: PGlite;
  let memory: MultiDomainMemoryService;
  let reads: MultiDomainObservationReadRepository;
  let responder: DomainMemoryToolResponder;

  beforeAll(async() => {
    db = new PGlite();
    await db.exec(up0193);
    await db.exec(up0225);
  }, 120_000);

  afterAll(async() => {
    await db.close();
  });

  beforeEach(async() => {
    await db.exec('TRUNCATE multi_domain_observation_evidence, multi_domain_observation_revisions, multi_domain_observations, multi_domain_observation_bookmarks');
    const writes = new MultiDomainObservationRepository({
      transaction: cb => db.transaction(tx => cb({ query: (sql: string, params?: unknown[]) => tx.query(sql, params as any[]) } as never)),
    });
    reads = new MultiDomainObservationReadRepository({ query: async(sql, params) => (await db.query(sql, params as any[])).rows as any });
    memory = new MultiDomainMemoryService(new MultiDomainObservationValidator(), writes, reads);
    responder = new DomainMemoryToolResponder({ async report() { /* diagnostics only */ } });
  });

  const manual = (overrides: Record<string, unknown> = {}) => ({
    domain: 'human', content: 'Jonathon likes his coffee black.', level: 'fact', ...overrides,
  });
  const provenance = (overrides: Record<string, unknown> = {}) => ({
    source_thread_id: 'thread-1', source_conversation_id: 'conv-1', from_seq: 3, to_seq: 4, evidence: 'User: black coffee.',
    ...overrides,
  });
  const add = (raw: Record<string, unknown>, threadId: string | null = null) =>
    responder.runWrite('add domain memory', raw, id => memory.domainOf(id), () => memory.add(raw, WRITER, { executionThreadId: threadId }), threadId);
  const supersede = (raw: Record<string, unknown>) =>
    responder.runWrite('supersede domain memory', raw, id => memory.domainOf(id), () => memory.supersede(raw, WRITER));
  const body = (response: { responseString: string }) => JSON.parse(response.responseString);
  const rowCount = async() => Number(((await db.query('SELECT count(*)::int AS n FROM multi_domain_observation_revisions')).rows[0] as { n: number }).n);

  // Story: Jonathon can save a memory that has no transcript behind it, giving only domain, sentence and level
  // Asked: 2026-12-26 · Source: Jonathon chat "i can think of plenty of memories that should not require transcripts" (ACCEPTANCE.md D1)
  // Catches: add refusing or erroring when no transcript fields are given, or returning no id
  it('D1 saves a sentence given only domain, content and level and returns an id', async() => {
    const response = await add(manual());
    expect(response.successBoolean).toBe(true);
    const created = body(response);
    expect(created.outcome).toBe('created');
    expect(created.record.observationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.record.provenance).toBeNull();
    expect((await memory.search({ domains: ['human'], query: 'coffee black' }))[0]).toMatchObject({ content: 'Jonathon likes his coffee black.', isCurrent: true });
  });

  // Story: A memory saved with full transcript provenance keeps source thread, conversation, seq range and evidence as before
  // Asked: 2026-12-26 · Source: ACCEPTANCE.md D2
  // Catches: provenance dropped, nulled or reshaped when it is supplied
  it('D2 stores full provenance exactly as given, including optional agent and channel', async() => {
    const response = await add(manual(provenance({ source_agent_id: 'agent-9', source_channel_id: 'chan-2' })));
    expect(response.successBoolean).toBe(true);
    const [found] = await memory.search({ domains: ['human'], query: 'coffee' });
    expect(found.provenance).toEqual({
      sourceThreadId: 'thread-1', sourceConversationId: 'conv-1', sourceAgentId: 'agent-9', sourceChannelId: 'chan-2',
      fromSeq: '3', toSeq: '4', evidence: 'User: black coffee.',
    });
    // Same sentence, same range: still deduped on the transcript key.
    expect(body(await add(manual(provenance()))).outcome).toBe('duplicate');
    expect(await rowCount()).toBe(1);
  });

  // Story: Jonathon can correct a memory without a transcript; the old sentence stays as history
  // Asked: 2026-12-26 · Source: ACCEPTANCE.md D3
  // Catches: supersede refusing without provenance, or overwriting/losing the old revision
  it('D3 supersedes without provenance, writes a new current revision and keeps the old one as history', async() => {
    const created = body(await add(manual())).record;
    const response = await supersede({
      observation_id: created.observationId, revision_id: created.revisionId, content: 'Jonathon likes his coffee with oat milk.', level: 'fact', reason: 'taste changed',
    });
    expect(response.successBoolean).toBe(true);
    expect(body(response).outcome).toBe('superseded');
    const history = await reads.history(created.observationId);
    expect(history.map(r => [r.revisionNumber, r.isCurrent, r.content])).toEqual(expect.arrayContaining([
      [1, false, 'Jonathon likes his coffee black.'],
      [2, true, 'Jonathon likes his coffee with oat milk.'],
    ]));
    expect(history).toHaveLength(2);
    expect(history.every(r => r.provenance === null)).toBe(true);
  });

  // Story: Saving the same sentence twice without a transcript does not create two memories
  // Asked: 2026-12-26 · Source: ACCEPTANCE.md D4 + manager decisions (dedupe per domain; archived match reported)
  // Catches: duplicate rows from a provenance-less retry, a stored duplicate of a transcript-backed sentence, or a cross-domain false duplicate
  it('D4 reports duplicate for the same sentence in the same domain and stores one row', async() => {
    expect(body(await add(manual())).outcome).toBe('created');
    const again = await add(manual({ content: '  jonathon LIKES his coffee black. ' }));
    expect(again.successBoolean).toBe(true);
    expect(body(again).outcome).toBe('duplicate');
    expect(await rowCount()).toBe(1);

    // Another domain may hold the same sentence.
    expect(body(await add(manual({ domain: 'world' }))).outcome).toBe('created');
    expect(await rowCount()).toBe(2);
  });

  it('D4 treats a manual add of a sentence already stored with provenance as duplicate, and an archived match as archived_duplicate', async() => {
    await add(manual(provenance()));
    expect(body(await add(manual())).outcome).toBe('duplicate');
    expect(await rowCount()).toBe(1);

    const first = body(await add(manual({ content: 'Jonathon keeps a standing desk.' }))).record;
    await memory.archive({ observation_id: first.observationId, reason: 'no longer true' }, WRITER);
    const archived = body(await add(manual({ content: 'Jonathon keeps a standing desk.' })));
    expect(archived.outcome).toBe('archived_duplicate');
    expect(archived.record.observationId).toBe(first.observationId);
    expect(await rowCount()).toBe(2);
  });

  // Story: Superseding a manual memory back to an earlier sentence works
  // Asked: 2026-12-26 · Source: manager decision on D3/D4 (manual supersede back moves the head)
  // Catches: the dedupe index blocking a revert, or the head not moving
  it('D3 superseding back to an earlier sentence on a manual memory moves the head back', async() => {
    const a = body(await add(manual())).record;
    const b = body(await supersede({ observation_id: a.observationId, revision_id: a.revisionId, content: 'Jonathon likes tea.', level: 'fact', reason: 'changed' })).record;
    const c = await supersede({ observation_id: a.observationId, revision_id: b.revisionId, content: 'Jonathon likes his coffee black.', level: 'fact', reason: 'changed back' });
    expect(c.successBoolean).toBe(true);
    expect(body(c).outcome).toBe('superseded');
    const current = (await reads.history(a.observationId)).filter(r => r.isCurrent);
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ revisionNumber: 3, content: 'Jonathon likes his coffee black.' });
  });

  // Story: Half-given provenance is refused with a message naming what is missing, and nothing is stored
  // Asked: 2026-12-26 · Source: ACCEPTANCE.md D5 (all-or-none)
  // Catches: a partial provenance row being stored, or a refusal that does not say which fields are missing
  it('D5 refuses partial provenance on add and supersede, naming the missing fields, storing nothing', async() => {
    const partial = await add(manual({ source_conversation_id: 'conv-1', from_seq: 3 }));
    expect(partial.successBoolean).toBe(false);
    expect(partial.responseString).toContain('provenance_partial');
    for (const field of ['source_thread_id', 'to_seq', 'evidence']) expect(partial.responseString).toContain(field);
    expect(partial.responseString).not.toMatch(/missing.*source_conversation_id/);
    expect(await rowCount()).toBe(0);

    // Blank strings and null count as absent, so these are partial too, and an all-blank call is a plain manual save.
    const blanks = await add(manual({ source_thread_id: 't', source_conversation_id: '  ', from_seq: null, to_seq: null, evidence: '' }));
    expect(blanks.responseString).toContain('provenance_partial');
    expect((await add(manual({ source_thread_id: '', source_conversation_id: null, evidence: '   ' }))).successBoolean).toBe(true);

    // Agent/channel alone are not provenance.
    const extras = await add(manual({ content: 'Jonathon owns a bike.', source_agent_id: 'agent-9' }));
    expect(extras.successBoolean).toBe(false);
    expect(extras.responseString).toContain('provenance_partial');

    const created = body(await add(manual({ content: 'Jonathon owns a car.' }))).record;
    const sup = await supersede({
      observation_id: created.observationId, revision_id: created.revisionId, content: 'Jonathon owns two cars.', level: 'fact', reason: 'more',
      source_conversation_id: 'conv-1',
    });
    expect(sup.successBoolean).toBe(false);
    expect(sup.responseString).toContain('provenance_partial');
    expect(await rowCount()).toBe(2);
  });

  // Story: Memories saved without a transcript still show up in search, list and prompt recall, labelled as manual
  // Asked: 2026-12-26 · Source: ACCEPTANCE.md D6
  // Catches: a null-provenance row crashing recall/search/list or being rendered with a bogus conversation source
  it('D6 search, list and recall handle provenance-less records and show their source as manual', async() => {
    const created = body(await add(manual({ domain: 'projects', content: 'The Alder project ships on Fridays.' }))).record;
    await add(manual({ domain: 'projects', content: 'The Birch project ships on Mondays.', ...provenance() }));

    const searched = await memory.search({ domains: ['projects'], query: 'Alder ships' });
    expect(searched.find(r => r.observationId === created.observationId)).toMatchObject({ provenance: null, source: { kind: 'manual' }, evidenceCount: 0 });
    const listed = await memory.list({ domains: ['projects'] });
    expect(listed).toHaveLength(2);
    expect(listed.find(r => r.observationId === created.observationId)?.provenance).toBeNull();
    expect(await memory.list({ domains: ['projects'], source_conversation_id: 'conv-1' })).toHaveLength(1);

    const provider = new MultiDomainObservationRecallProvider(new MultiDomainObservationRecallFactory(reads));
    const result = await provider.retrieve('Alder project ships Fridays', 4_000);
    expect(result.status).toBe('ready');
    const item = result.memoryEvidence.find(e => e.statement.includes('Alder'));
    expect(item?.source).toEqual({ kind: 'manual', id: created.observationId });
    expect(JSON.stringify(result)).not.toContain('"null"');
  });

  // Story: The automatic per-domain memory writers keep attaching transcript provenance
  // Asked: 2026-12-26 · Source: ACCEPTANCE.md D7
  // Catches: a domain-writer thread silently saving memories with no transcript link
  it('D7 refuses a provenance-less write from a domain-writer thread and accepts it with provenance', async() => {
    const refused = await add(manual(), WRITER_THREAD);
    expect(refused.successBoolean).toBe(false);
    expect(refused.responseString).toContain('provenance_required_for_writer');
    expect(await rowCount()).toBe(0);

    const ok = await add(manual(provenance()), WRITER_THREAD);
    expect(ok.successBoolean).toBe(true);
    expect((await memory.search({ domains: ['human'], query: 'coffee' }))[0].provenance?.sourceConversationId).toBe('conv-1');

    const created = body(ok).record;
    const sup = await responder.runWrite('supersede domain memory', {}, id => memory.domainOf(id),
      () => memory.supersede({ observation_id: created.observationId, revision_id: created.revisionId, content: 'Jonathon likes tea.', level: 'fact', reason: 'x' }, WRITER, { executionThreadId: WRITER_THREAD }),
      WRITER_THREAD);
    expect(sup.responseString).toContain('provenance_required_for_writer');
  });

  // Story: Merging extra evidence into a memory still requires full transcript provenance
  // Asked: 2026-12-26 · Source: ACCEPTANCE.md D8 (merge keeps it required)
  // Catches: merge_domain_memory_evidence accepting an evidence row with no transcript
  it('D8 merge_domain_memory_evidence still requires every provenance field', async() => {
    const created = body(await add(manual())).record;
    await expect(memory.mergeEvidence({ observation_id: created.observationId, level: 'fact' }, WRITER)).rejects.toThrow();
    await expect(memory.mergeEvidence({ observation_id: created.observationId, level: 'fact', source_conversation_id: 'c' }, WRITER)).rejects.toThrow();
    const merged = await memory.mergeEvidence({ observation_id: created.observationId, level: 'fact', ...provenance() }, WRITER);
    expect(merged.outcome).toBe('merged');
  });

  // Story: The add/supersede tools tell agents provenance is optional; merge tells them it is required
  // Asked: 2026-12-26 · Source: ACCEPTANCE.md D8
  // Catches: a tool schema that still demands (or no longer demands) transcript fields, so agents get refused at the schema
  it('D8 add and supersede schemas mark every provenance field optional while merge keeps the five core fields required', () => {
    const schema = (name: string) => domainMemoryToolManifests.find(m => m.name === name)!.schemaDef as Record<string, { optional?: boolean }>;
    const core = ['source_thread_id', 'source_conversation_id', 'from_seq', 'to_seq', 'evidence'];
    for (const tool of ['add_domain_memory', 'supersede_domain_memory']) {
      for (const field of [...core, 'source_agent_id', 'source_channel_id']) expect(schema(tool)[field].optional, `${ tool }.${ field }`).toBe(true);
    }
    for (const field of core) expect(schema('merge_domain_memory_evidence')[field].optional, field).not.toBe(true);
    expect(schema('add_domain_memory').domain.optional).not.toBe(true);
    expect(schema('add_domain_memory').content.optional).not.toBe(true);
  });

  // Story: The database itself rejects half-provenance rows and one-sided rollback never discards memories
  // Asked: 2026-12-26 · Source: manager decisions (DB all-or-none CHECK, down migration RAISEs)
  // Catches: a bypass of the service writing partial provenance; a down migration that corrupts or loses provenance-less rows
  it('migration: DB refuses partial provenance, and down refuses to run while provenance-less rows exist', async() => {
    const created = body(await add(manual())).record;
    await expect(db.query(`UPDATE multi_domain_observation_revisions SET source_conversation_id = 'conv-x' WHERE revision_id = $1`, [created.revisionId])).rejects.toThrow();
    await expect(db.query(`UPDATE multi_domain_observation_revisions SET source_agent_id = 'a' WHERE revision_id = $1`, [created.revisionId])).rejects.toThrow();
    await expect(db.exec(down0225)).rejects.toThrow(/provenance-less/);
    expect(await rowCount()).toBe(1);

    // With no provenance-less rows, down applies and up restores the optional shape.
    await db.exec('TRUNCATE multi_domain_observation_evidence, multi_domain_observation_revisions, multi_domain_observations');
    await db.exec(down0225);
    await db.exec(up0225);
    expect(body(await add(manual())).outcome).toBe('created');
  });
});
