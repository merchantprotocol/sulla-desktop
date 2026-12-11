// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Real Postgres: audit spool delivery through AuditSpoolRepository, hash-chain order, the delivery
// lock and the per-connection audit identity. Own schema, real 031 spool migration.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appendAuditLine, type AuditEventLine } from '../src/auditChain.js';
import { auditContext, PoolAuditContext } from '../src/auditContext.js';
import { FileAuditWriter } from '../src/fileAudit.js';
import { TransactionRunner } from '../src/FilesTransaction.js';
import { AuditSpoolRepository } from '../src/Repositories/AuditSpoolRepository.js';

const databaseUrl = process.env.SULLA_FILES_TEST_DATABASE_URL;
const migration = (name:string) => readFileSync(new URL(`../migrations/${ name }`, import.meta.url), 'utf8');

describe.skipIf(!databaseUrl)('audit spool delivery (real Postgres)', () => {
  const schema = `files_audit_spec_${ randomUUID().replaceAll('-', '') }`;
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 3, options: `-c search_path=${ schema }` });
  const repository = new AuditSpoolRepository(pool);
  let logsId = '';

  beforeAll(async() => {
    await pool.query(`CREATE SCHEMA ${ schema }`);
    await pool.query('CREATE TABLE collections(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),system_area text)');
    await pool.query(`CREATE TABLE files(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),collection_id uuid NOT NULL,path text NOT NULL,
      current_version_id uuid,deleted_at timestamptz,UNIQUE(collection_id,path))`);
    await pool.query('CREATE TABLE files_protected_files(file_id uuid PRIMARY KEY)');
    await pool.query('CREATE TABLE file_folders(collection_id uuid NOT NULL,path text NOT NULL)');
    await pool.query(migration('031_file_audit_spool.sql'));
    // The writer now takes the same scoped namespace lock as normal file writes. Keep this
    // focused fixture aligned with the production function introduced by migration 067.
    await pool.query(migration('067_scoped_namespace_trigger.sql'));
    await pool.query(migration('074_audit_spool_retry_quarantine.sql'));
  });
  afterAll(async() => { await pool.query(`DROP SCHEMA IF EXISTS ${ schema } CASCADE`); await pool.end() });
  beforeEach(async() => {
    await pool.query('TRUNCATE files, files_audit_spool, collections');
    logsId = (await pool.query("INSERT INTO collections(system_area) VALUES('logs') RETURNING id")).rows[0].id;
  });

  const event = (action:string, subjectId = 'f1') => ({ subjectKind: 'file', subjectId, action, actor: 'agent', result: 'ok' });
  async function spool(...events:object[]) { for (const item of events) await pool.query('INSERT INTO files_audit_spool(event) VALUES($1)', [item]) }

  function writer(failFirstAppend = false) {
    const contents = new Map<string, string>();
    let writes = 0;
    const baseVersionIds: Array<string | null | undefined> = [];
    let failWrites = failFirstAppend;
    const audit = new FileAuditWriter(pool,
      async id => Buffer.from(contents.get(id) ?? ''),
      async(collectionId, bytes) => ({ collectionId, size: bytes.length }),
      async(client, collectionId, path, bytes, _staged, fileId, baseVersionId) => {
        baseVersionIds.push(baseVersionId);
        const versionId = randomUUID();
        const id = fileId
          ? (await client.query('UPDATE files SET current_version_id=$2 WHERE id=$1 RETURNING id', [fileId, versionId])).rows[0].id
          : (await client.query('INSERT INTO files(collection_id,path,current_version_id) VALUES($1,$2,$3) RETURNING id', [collectionId, path, versionId])).rows[0].id;
        contents.set(id, bytes.toString('utf8'));
        writes++;
        if (failWrites) throw new Error('simulated crash before commit')
      },
      new TransactionRunner(pool, undefined, { slowTransaction: () => undefined }));
    const lines = async(path:string) => {
      const file = (await pool.query('SELECT id FROM files WHERE collection_id=$1 AND path=$2', [logsId, path])).rows[0];
      return (contents.get(file?.id) ?? '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as AuditEventLine);
    };
    return { audit, lines, writes: () => writes, baseVersionIds, recover: () => { failWrites = false } };
  }

  function expectValidChain(lines:AuditEventLine[]) {
    lines.forEach((line, index) => {
      const { hash, prevHash: _prev, ts, ...input } = line;
      expect(line.prevHash).toBe(index ? lines[index - 1].hash : '');
      expect(hash).toBe(appendAuditLine(input, index ? lines[index - 1] : undefined, ts).hash);
    });
  }

  // risk: audit integrity — events must land in spool order with an unbroken hash chain, also across drains.
  it('appends spooled events in spool order with a verifiable hash chain that continues across drains', async() => {
    await spool(event('create'), event('write'), event('trash'));
    const { audit, lines } = writer();
    await audit.drain();
    expect((await pool.query('SELECT count(*)::int n FROM files_audit_spool')).rows[0].n).toBe(0);
    await spool(event('restore'));
    await audit.drain();
    const chain = await lines('audit/files/f1.jsonl');
    expect(chain.map(line => line.action)).toEqual(['create', 'write', 'trash', 'restore']);
    expectValidChain(chain);
  });

  // risk: audit integrity — rows on both sides of a batch boundary remain ordered and chained.
  it('appends more than one batch in order with one log version per batch', async() => {
    const actions=Array.from({length:205},(_value,index)=>`event-${index}`);
    await spool(...actions.map(action=>event(action,'multi-batch')));
    const spoolInsertCount=(await pool.query('SELECT count(*)::int n FROM files_audit_spool')).rows[0].n;
    const {audit,lines,writes}=writer();
    await audit.drain();
    const chain=await lines('audit/files/multi-batch.jsonl');
    expect(chain).toHaveLength(spoolInsertCount);
    expect(chain.map(line=>line.action)).toEqual(actions);
    expectValidChain(chain);
    expect(writes()).toBe(3);
    expect((await pool.query('SELECT count(*)::int n FROM files_audit_spool')).rows[0].n).toBe(0);
  });

  // risk: audit loss/duplicates — a failed batch commit must leave every selected event for retry.
  it('redelivers every event once when a batch write rolls back mid-append', async() => {
    const actions=['create','write','rename','trash','restore'];
    await spool(...actions.map(action=>event(action,'rollback-batch')));
    const {audit,lines,recover}=writer(true);
    await audit.drain();
    expect((await pool.query('SELECT count(*)::int n FROM files_audit_spool')).rows[0].n).toBe(actions.length);
    expect(await lines('audit/files/rollback-batch.jsonl')).toEqual([]);
    // The retry policy intentionally schedules failures seconds apart; move the synthetic clock boundary due.
    await pool.query('UPDATE files_audit_spool SET next_attempt_at=now()');
    recover();
    await audit.drain();
    const chain=await lines('audit/files/rollback-batch.jsonl');
    expect(chain.map(line=>line.action)).toEqual(actions);
    expect(new Set(chain.map(line=>line.hash)).size).toBe(actions.length);
    expectValidChain(chain);
    expect((await pool.query('SELECT count(*)::int n FROM files_audit_spool')).rows[0].n).toBe(0);
  });

  // Story: Jonathon can trust that malformed audit events are quarantined with a reason instead of deleted silently or retried forever.
  // Asked: 2026-12-11 · Source: QA-FIXES-2026-12-11-BRIEF.md S7
  // Catches: a non-retryable row disappearing or remaining in an unbounded retry loop.
  it('routes vault events to audit/vault and quarantines an invalid event with a reason', async() => {
    await spool({ ...event('read', 's1'), subjectKind: 'vault-secret' });
    await spool({ ...event('write', 's1'), meta: { password: 'x' } });
    await spool({ ...event('write', 's1'), subjectKind: 'vault-secret' });
    const { audit, lines } = writer();
    await audit.drain();
    expect((await lines('audit/vault/s1.jsonl')).map(line => line.action)).toEqual(['read','write']);
    const left = (await pool.query('SELECT status,attempt_count,quarantine_reason FROM files_audit_spool')).rows;
    expect(left).toEqual([{ status: 'quarantined', attempt_count: 1, quarantine_reason: expect.stringContaining('Invalid audit event') }]);
  });

  // Story: Jonathon can trust that transient audit failures retry seconds apart, stop after the bounded maximum, and preserve later events in the same chain until the first is resolved.
  // Asked: 2026-12-11 · Source: QA-FIXES-2026-12-11-BRIEF.md S7
  // Catches: tight retry loops, unbounded attempts, or a later same-chain event overtaking a backed-off predecessor.
  it('backs off transient failures, preserves per-chain order, and quarantines at the attempt limit', async() => {
    await spool(event('first', 'ordered'), event('second', 'ordered'), event('other', 'other-chain'));
    const rows = (await pool.query('SELECT id FROM files_audit_spool ORDER BY id')).rows;
    const firstId = rows[0].id;
    await repository.recordFailures([{ id: firstId, message: 'temporary outage', retryable: true }], {
      maxAttempts: 2, initialDelaySeconds: 5, maxDelaySeconds: 300,
    });
    const state = (await pool.query('SELECT status,attempt_count,next_attempt_at > now() AS delayed FROM files_audit_spool WHERE id=$1', [firstId])).rows[0];
    expect(state).toEqual({ status: 'pending', attempt_count: 1, delayed: true });
    expect((await repository.pendingBatch()).map(row => row.event.action)).toEqual(['other']);
    await pool.query('UPDATE files_audit_spool SET next_attempt_at=now() WHERE id=$1', [firstId]);
    await repository.recordFailures([{ id: firstId, message: 'still unavailable', retryable: true }], {
      maxAttempts: 2, initialDelaySeconds: 5, maxDelaySeconds: 300,
    });
    expect((await pool.query('SELECT status,attempt_count,quarantine_reason FROM files_audit_spool WHERE id=$1', [firstId])).rows[0])
      .toEqual({ status: 'quarantined', attempt_count: 2, quarantine_reason: 'still unavailable' });
  });

  // Story: Jonathon's audit appends replace the current log version without a 428 conflict, while retaining prior versions in Files history.
  // Asked: 2026-12-11 · Source: QA-FIXES-2026-12-11-BRIEF.md S7
  // Catches: an append omitting baseVersionId and failing Files replacement validation.
  it('passes the current audit-log version as baseVersionId on append', async() => {
    await spool(event('create', 'base-version'));
    const first = writer();
    await first.audit.drain();
    await spool(event('write', 'base-version'));
    const second = writer();
    await second.audit.drain();
    expect(second.baseVersionIds).toEqual([expect.any(String)]);
  });

  // risk: ordering — while another instance holds the delivery lock nothing is appended or dropped.
  it('backs off without delivering while another transaction holds the delivery lock', async() => {
    await spool(event('create'));
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      expect(await repository.tryDeliveryLock(holder)).toBe(true);
      await writer().audit.drain();
      expect((await pool.query('SELECT count(*)::int n FROM files_audit_spool')).rows[0].n).toBe(1);
    } finally { await holder.query('ROLLBACK'); holder.release() }
  });

  // risk: duplicates — a spool row already delivered is reported gone; the oldest pending is next.
  it('returns the oldest pending event and reports a delivered row as gone', async() => {
    await spool(event('a'), event('b'));
    const first = await repository.nextPending();
    expect(first?.event.action).toBe('a');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await repository.deletePending(client, first!.id);
      expect(await repository.lockPending(client, first!.id)).toBe(false);
      await client.query('COMMIT');
    } finally { client.release() }
    expect((await repository.nextPending())?.event.action).toBe('b');
    expect(await repository.findLogsCollectionId()).toBe(logsId);
  });

  // risk: audit attribution — each checked-out connection carries the request's actor.
  it('tags each checked-out connection with the async context identity', async() => {
    const tagged = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    try {
      new PoolAuditContext(tagged).install();
      const read = () => tagged.query("SELECT current_setting('sulla.audit_actor',true) actor,current_setting('sulla.audit_request_id',true) req");
      expect((await auditContext.run({ actor: 'agent-7', requestId: 'r-1' }, read)).rows[0]).toEqual({ actor: 'agent-7', req: 'r-1' });
      expect((await read()).rows[0]).toEqual({ actor: 'sulla-files', req: '' });
    } finally { await tagged.end() }
  });
});
