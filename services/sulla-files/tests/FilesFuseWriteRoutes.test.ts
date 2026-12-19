// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Characterizes the Files-mount write routes moved out of app.ts (FuseFileRoutes, FuseContentRoutes,
// FuseMetadataRoutes with FuseWriteRepository and FileMetadataRepository) on the real app and a real Postgres.
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { RetryableDatabaseError, TransactionRunner } from '../src/FilesTransaction.js';
import { lockStoredNamespace } from '../src/storedNamespace.js';
import { WatchedFolderRepository } from '../src/Repositories/WatchedFolderRepository.js';
import { WatchedFileIngestor } from '../src/WatchedFileIngestor.js';
import { databaseUrl, FilesRoutesFixture } from './FilesAppFixture.js';

vi.mock('@aws-sdk/client-s3', () => ({ S3Client:class {}, PutObjectCommand:class {}, GetObjectCommand:class {}, HeadObjectCommand:class {}, DeleteObjectCommand:class {}, ListObjectsV2Command:class {} }));

describe.skipIf(!databaseUrl)('Files mount write routes (real app, real Postgres)', () => {
  const fixture = new FilesRoutesFixture();
  beforeAll(() => fixture.start(), 30_000);
  afterAll(() => fixture.stop());
  const sha256 = (value:string) => createHash('sha256').update(value).digest('hex');
  const current = async(id:string) => (await fixture.pool.query('SELECT path,current_version_id,deleted_at FROM files WHERE id=$1', [id])).rows[0];
  const versionRow = async(versionId:string) => (await fixture.pool.query('SELECT parent_version_id FROM file_versions WHERE id=$1', [versionId])).rows[0];
  const versionCount = async(id:string) => (await fixture.pool.query('SELECT count(*)::int AS n FROM file_versions WHERE file_id=$1', [id])).rows[0].n as number;
  const write = (id:string, version:string, base:string, next:string) => fixture.request(`/v1/fuse/files/${ id }/content`, 'PUT', {
    body: Buffer.from(next), headers: { 'content-type': 'text/plain', 'if-match': `"${ version }"`, 'x-sulla-source-hash': sha256(base) } });

  it('creates a file, revives a trashed path with its history and audits the create', async() => {
    // risk: data accuracy — recreating a deleted path must revive the same file, not fail or fork it.
    const id = await fixture.createFile('mount/revive.txt');
    const first = (await current(id)).current_version_id;
    expect((await fixture.request(`/v1/fuse/files/${ id }`, 'DELETE')).status).toBe(204);
    expect((await current(id)).deleted_at).not.toBeNull();
    expect((await fixture.createFile('mount/revive.txt'))).toBe(id);
    const revived = await current(id);
    expect(revived.deleted_at).toBeNull();
    // Trash appends a deleted 'Moved to Trash' tombstone on top of the first version; the revived version follows it.
    const parentOf = async(versionId:string) => (await fixture.pool.query('SELECT parent_version_id,deleted,message FROM file_versions WHERE id=$1', [versionId])).rows[0];
    const tombstoneId = (await parentOf(revived.current_version_id)).parent_version_id;
    expect(await parentOf(tombstoneId)).toEqual({ parent_version_id: first, deleted: true, message: 'Moved to Trash' });
    expect((await fixture.pool.query("SELECT count(*)::int AS n FROM audit_log WHERE file_id=$1 AND action='fuse-create'", [id])).rows[0].n).toBe(2);
  });

  it('writes content against the current version, rejects a stale full rewrite and replays a committed retry', async() => {
    // risk: lost updates / duplicate versions — mount writes must be version-checked and idempotent on retry.
    const id = await fixture.createFile('mount/edit.txt'); const v1 = (await current(id)).current_version_id;
    const saved = await write(id, v1, 'body of mount/edit.txt', 'line one\nbody of mount/edit.txt');
    expect(saved.status).toBe(200);
    expect(saved.headers.etag).toBe(`"${ saved.body.versionId }"`);
    expect(saved.body).toMatchObject({ id, path: 'mount/edit.txt', sourceHash: sha256('line one\nbody of mount/edit.txt') });
    const replay = await write(id, v1, 'body of mount/edit.txt', 'line one\nbody of mount/edit.txt');
    expect(replay.body.versionId).toBe(saved.body.versionId);
    expect((await write(id, v1, 'body of mount/edit.txt', 'body of mount/edit.txt\nline two')).status).toBe(409);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('line one\nbody of mount/edit.txt');
    expect(await write(id, v1, 'not the base', 'z')).toMatchObject({ status: 409, body: { error: 'Files mount version changed' } });
  });

  it('admits only one full replacement from a shared base across buffered and streamed writers', async() => {
    // risk: lost updates — even different write engines must contend on the same persisted head.
    const path = 'mount/concurrent-write.txt';
    const id = await fixture.createFile(path);
    const base = `body of ${ path }`;
    const initial = (await current(id)).current_version_id;
    const big = 'b'.repeat(1_572_865);
    const responses = await Promise.all([
      write(id, initial, base, 'writer-a'),
      fixture.request(`/v1/fuse/files/${ id }/content/stream`, 'PUT', { body: Buffer.from(big),
        headers: { 'if-match': `"${ initial }"`, 'x-sulla-source-hash': sha256(base) } }),
    ]);
    expect(responses.map(item => item.status).sort()).toEqual([200, 409]);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe(responses[0].status === 200 ? 'writer-a' : big);
    expect((await fixture.pool.query('SELECT parent_version_id FROM file_versions WHERE file_id=$1 AND id<>$2', [id, initial])).rows)
      .toEqual([{ parent_version_id: initial }]);
  });

  it('serializes two incident-sized writers that both reached commit on the same base', async() => {
    // risk: cross-mount lost updates — confirm both independent HTTP transactions queued on the path lock.
    const path = 'mount/large-race.txt';
    const id = await fixture.createFile(path);
    const initial = (await current(id)).current_version_id;
    const lock = await fixture.pool.connect();
    let attempts:Promise<Awaited<ReturnType<typeof fixture.request>>>[] = [];
    try {
      await lock.query('BEGIN');
      await lockStoredNamespace(lock, fixture.collectionId, path);
      const holder = (await lock.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      attempts = ['a','b'].map(char => fixture.request(`/v1/fuse/files/${ id }/content/stream-cas`, 'PUT', {
        body: Buffer.from(char.repeat(1_572_865)), headers: {
          'if-match': `"${ initial }"`, 'x-sulla-source-hash': sha256(`body of ${ path }`),
        },
      }));
      await vi.waitFor(async() => {
        const waiting = await fixture.admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))', [holder]);
        expect(waiting.rows[0].n).toBe(2);
      }, { timeout: 4000 });
    } finally {
      await lock.query('ROLLBACK'); lock.release();
    }
    const replies = await Promise.all(attempts);
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 409]);
    const content = await fixture.request(`/v1/fuse/files/${ id }/content`);
    expect(sha256(content.body)).toBe(sha256((replies[0].status === 200 ? 'a' : 'b').repeat(1_572_865)));
  });

  it('saves an upload with no base as a new version and still rejects an old base across a service restart', async() => {
    // risk: lost updates at incident size — CAS state must come from Postgres, not an in-process lock.
    const path = 'mount/restart.txt';
    const id = await fixture.createFile(path);
    const initial = (await current(id)).current_version_id;
    const upload = `/v1/files/upload?collectionId=${ fixture.collectionId }&path=${ encodeURIComponent(path) }`;
    const bytes = Buffer.alloc(1_572_865, 97);
    // Story: Files accepts a write over an existing file with no base version (Jonathon, 2026-12-16 brief + 2:14 PM direction).
    // Catches: HTTP 428 returned for a write that names no base version.
    expect((await fixture.request(`${ upload }&baseVersionId=null`, 'PUT', { body: bytes })).status).toBe(400);
    const saved = await fixture.request(upload, 'PUT', { body: bytes });
    expect(saved.status).toBe(201);
    expect((await fixture.pool.query('SELECT parent_version_id FROM file_versions WHERE id=$1', [saved.body.current_version_id])).rows[0].parent_version_id).toBe(initial);
    await fixture.restart();
    expect((await fixture.request(`${ upload }&baseVersionId=${ initial }`, 'PUT', { body: Buffer.from('stale') })).status).toBe(409);
    const content = await fixture.request(`/v1/fuse/files/${ id }/content`);
    expect(content.headers.etag).toBe(`"${ saved.body.current_version_id }"`);
    expect(sha256(content.body)).toBe(sha256(bytes.toString()));
  });

  it('does not let the legacy watched root replace a head that differs from the last synced disk bytes', async() => {
    // risk: cross-writer lost updates — legacy watchers must not use the newest head to bless stale bytes.
    const path = 'watched.txt';
    const trackedCollection = randomUUID();
    await fixture.pool.query(`INSERT INTO collections(id,owner_user_id,name,kind,home,encrypted_data_key,dedup_key_ciphertext,retention_policy,published,legacy_source,explorer_path)
      VALUES($1,$2,'Tracked fixture','knowledge','desktop-only','{}','{}','{}',TRUE,FALSE,$3)`,
    [trackedCollection, fixture.userId, `tracked-${ trackedCollection }`]);
    const root = fixture.config.fileRoots[0];
    const native = join(root.path, path);
    const ingestor = new WatchedFileIngestor(fixture.pool, fixture.config, fixture.store);
    const states = new WatchedFolderRepository(fixture.pool);
    await writeFile(native, 'initial');
    expect(await ingestor.ingest(root, trackedCollection, path, 1, undefined, new Map())).toBe(true);
    let base = (await states.rootStates(root.id)).find(row => row.path === path)!;
    await writeFile(native, 'local update');
    expect(await ingestor.ingest(root, trackedCollection, path, 2, base, new Map())).toBe(true);
    base = (await states.rootStates(root.id)).find(row => row.path === path)!;
    const winner = await write(base.file_id, (await current(base.file_id)).current_version_id, 'local update', 'remote update');
    expect(winner.status).toBe(200);
    await writeFile(native, 'other local update');
    await expect(ingestor.ingest(root, trackedCollection, path, 3, base, new Map())).rejects.toMatchObject({ status: 409 });
    await expect(ingestor.softDelete(base)).rejects.toMatchObject({ status: 409 });
    await expect(ingestor.ingest(root, trackedCollection, path, 4, undefined, new Map())).rejects.toMatchObject({ status: 409 });
    expect((await fixture.request(`/v1/fuse/files/${ base.file_id }/content`)).body).toBe('remote update');
  });

  it('keeps concurrent literal append operations and leaves history intact', async() => {
    // risk: lost updates — reread and recompute the suffix after a CAS conflict.
    const path = 'Projects/spec/TASKS.md';
    const id = await fixture.createFile(path);
    const initial = (await current(id)).current_version_id;
    const endpoint = `/v1/agent-files/${ id }/append`;
    const token = fixture.token({ agent_id: 'worker', job_id: 'job' });
    const responses = await Promise.all(['\nfirst\n', '\nsecond\n'].map(text => fixture.request(endpoint, 'POST', { token, body: { text } })));
    expect(responses.map(item => item.status)).toEqual([201, 201]);
    const old = await fixture.request(`/v1/agent-files/${ id }?versionId=${ initial }`, 'GET', { token });
    expect(Buffer.from(old.body.content_base64, 'base64').toString()).toBe(`body of ${ path }`);
    const content = (await fixture.request(`/v1/fuse/files/${ id }/content`)).body;
    expect(content.split('\n').filter(Boolean).slice(1).sort()).toEqual(['first', 'second']);
    expect((await fixture.request(endpoint, 'POST', { token, body: { text: '' } })).status).toBe(400);
  });

  it('marks an append with a lost commit response as ambiguous without replaying it', async() => {
    // risk: duplicate data after an ambiguous append; simulate loss only after the real transaction committed.
    const id = await fixture.createFile('Projects/spec/append-ambiguous.md');
    const original = TransactionRunner.prototype.run;
    const spy = vi.spyOn(TransactionRunner.prototype, 'run').mockImplementation(async function(this:TransactionRunner, name, work) {
      const result = await original.call(this, name, work);
      if (name === 'agent-append') throw new RetryableDatabaseError(true);
      return result;
    });
    try {
      const reply = await fixture.request(`/v1/agent-files/${ id }/append`, 'POST', {
        token: fixture.token({ job_id: 'append-test' }), body: { text: '\nonce' },
      });
      expect(reply).toMatchObject({ status: 503, body: { code: 'APPEND_OUTCOME_UNKNOWN', error: expect.stringContaining('do not retry blindly') } });
    } finally { spy.mockRestore() }
    const content = await fixture.request(`/v1/fuse/files/${ id }/content`);
    expect(content.body).toBe('body of Projects/spec/append-ambiguous.md\nonce');
  });

  it('saves an agent write with no base as a new version, rejects a stale base and replays the original receipt', async() => {
    // risk: data loss and duplicate versions — missing, null and stale updates may not move the head.
    const path = 'Projects/spec/artifact.md';
    const token = fixture.token({ job_id: 'artifact-run' });
    const put = (details:object) => fixture.request('/v1/agent-files', 'POST', { token,
      body: { path, collectionId: fixture.collectionId, content: 'initial', mime: 'text/markdown', ...details } });
    const first = await put({ idempotencyKey: 'initial' });
    expect(first.status).toBe(201);
    // Story: an agent write over an existing file with no expectedVersionId saves as a new version, not HTTP 428 (Jonathon, 2026-12-16).
    // Catches: 428 returned for a write that names no base version, or the prior version being lost.
    const blind = await put({ content: 'blind' });
    expect(blind.status).toBe(201);
    expect(blind.body.fileId).toBe(first.body.fileId);
    expect((await fixture.pool.query('SELECT parent_version_id FROM file_versions WHERE id=$1', [blind.body.versionId])).rows[0].parent_version_id).toBe(first.body.versionId);
    expect((await put({ expectedVersionId: null, content: 'blind' })).status).toBe(400);
    expect((await put({ expectedVersionId: first.body.versionId, content: 'stale' })).status).toBe(409);
    const update = { expectedVersionId: blind.body.versionId, idempotencyKey: 'edit', content: 'changed' };
    const saved = await put(update);
    expect(saved.status).toBe(201);
    expect(await put(update)).toMatchObject({ status: 200, body: { versionId: saved.body.versionId } });
    expect((await put({ ...update, idempotencyKey: 'different' })).status).toBe(409);
    expect((await current(first.body.fileId)).current_version_id).toBe(saved.body.versionId);
    // Jonathon (2026-12-16): an agent write that names no base is saved as a new version on the head, not refused.
    const blindAgain = await put({ content: 'blind again' });
    expect(blindAgain.status).toBe(201);
    expect((await current(first.body.fileId)).current_version_id).toBe(blindAgain.body.versionId);
    expect((await versionRow(blindAgain.body.versionId)).parent_version_id).toBe(saved.body.versionId);
  });

  // risk: data loss — failure of the optional request-audit dual-write must not roll back a successful file version.
  it('commits the file version and durable spool row when audit_log rejects its dual-write', async() => {
    const id = await fixture.createFile('mount/audit-failure.txt');
    const initial = (await current(id)).current_version_id;
    await fixture.pool.query("ALTER TABLE audit_log ADD CONSTRAINT reject_fuse_write_audit CHECK (action <> 'fuse-write') NOT VALID");
    try {
      const saved = await write(id, initial, 'body of mount/audit-failure.txt', 'updated despite audit failure');
      expect(saved.status).toBe(200);
      expect(saved.body.versionId).not.toBe(initial);
      expect(await current(id)).toMatchObject({ path: 'mount/audit-failure.txt', current_version_id: saved.body.versionId });
      expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('updated despite audit failure');
      expect((await fixture.pool.query('SELECT count(*)::int AS n FROM file_versions WHERE id=$1 AND file_id=$2', [saved.body.versionId, id])).rows[0].n).toBe(1);
      expect((await fixture.pool.query("SELECT count(*)::int AS n FROM files_audit_spool WHERE event->>'subjectId'=$1 AND event->>'action'='write'", [id])).rows[0].n).toBeGreaterThan(0);
    } finally {
      await fixture.pool.query('ALTER TABLE audit_log DROP CONSTRAINT reject_fuse_write_audit');
    }
  });

  it('streams a version-checked write and enforces its headers', async() => {
    // risk: data accuracy — a streamed write must commit exactly the declared bytes on the expected base.
    const id = await fixture.createFile('mount/stream.txt'); const v1 = (await current(id)).current_version_id;
    const stream = (headers:Record<string, string>, body = Buffer.from('streamed')) => fixture.request(`/v1/fuse/files/${ id }/content/stream`, 'PUT', { body, headers });
    const written = await stream({ 'if-match': `"${ v1 }"`, 'x-sulla-source-hash': sha256('body of mount/stream.txt') });
    expect(written).toMatchObject({ status: 200, body: { id, sourceHash: sha256('streamed') } });
    expect(Number(written.body.size)).toBe(8);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('streamed');
    expect((await stream({ 'if-match': `"${ v1 }"`, 'x-sulla-source-hash': sha256('body of mount/stream.txt') })).status).toBe(409);
  });

  /** Bumps the file's operation_revision right after the route's unlocked row read, as a settling rename does. */
  const bumpAfterRowRead = (id:string, times:number) => {
    const original = fixture.pool.query.bind(fixture.pool) as (...args:any[]) => Promise<any>;
    const state = { bumps: 0 };
    const spy = vi.spyOn(fixture.pool, 'query').mockImplementation((async(...args:any[]) => {
      const result = await original(...args);
      if (state.bumps < times && args[0] === 'SELECT * FROM files WHERE id=$1' && args[1]?.[0] === id) {
        state.bumps++;
        await original("UPDATE files SET operation_revision=operation_revision+1 WHERE id=$1", [id]);
      }
      return result;
    }) as any);
    return { state, restore: () => spy.mockRestore() };
  };

  it('retries a mount rename when the row moves between its read and the locked check', async() => {
    // risk: data accuracy — `mv a b; mv b sub/c` failed EPERM (409 'The selected file changed') on the iMac soak.
    const id = await fixture.createFile('mount/race-a.txt');
    const race = bumpAfterRowRead(id, 1);
    try {
      expect(await fixture.request(`/v1/fuse/files/${ id }`, 'PATCH', { body: { path: 'mount/race-c.txt' } })).toMatchObject({ status: 200 });
    } finally { race.restore() }
    expect(race.state.bumps).toBe(1);
    expect((await current(id)).path).toBe('mount/race-c.txt');
  });

  it('gives up with 409 and leaves the file in place when the row keeps changing', async() => {
    // risk: availability — the retry must be bounded, and a refused move must not move anything.
    const id = await fixture.createFile('mount/race-busy.txt');
    const race = bumpAfterRowRead(id, 100);
    try {
      expect(await fixture.request(`/v1/fuse/files/${ id }`, 'PATCH', { body: { path: 'mount/race-busy-2.txt' } })).toMatchObject({ status: 409 });
    } finally { race.restore() }
    expect(race.state.bumps).toBe(4);
    expect((await current(id)).path).toBe('mount/race-busy.txt');
  });

  it('renames files, creates described folders and removes only empty ones', async() => {
    // risk: data accuracy — namespace moves and removals must never drop live files.
    const id = await fixture.createFile('mount/old-name.txt');
    expect(await fixture.request(`/v1/fuse/files/${ id }`, 'PATCH', { body: { path: 'mount/new-name.txt' } })).toMatchObject({ status: 200 });
    expect((await current(id)).path).toBe('mount/new-name.txt');
    const folder = await fixture.request('/v1/fuse/folders', 'POST', { body: { collectionId: fixture.collectionId, path: 'mount/fresh/inner' }, token: fixture.token({ agent_id: 'agent-x', job_id: 'job-x' }) });
    expect(folder).toMatchObject({ status: 201, body: { path: 'mount/fresh/inner', needsDescription: true } });
    expect(folder.body.description).toMatch(/^Created by agent-x on \d{4}-\d{2}-\d{2} — needs description$/);
    expect((await fixture.pool.query("SELECT description FROM file_folders WHERE collection_id=$1 AND path='mount/fresh'", [fixture.collectionId])).rows[0].description).toBe(folder.body.description);
    expect(await fixture.request(`/v1/fuse/folders?collectionId=${ fixture.collectionId }&path=mount`, 'DELETE')).toMatchObject({ status: 409, body: { error: 'folder is not empty' } });
    expect((await fixture.request(`/v1/fuse/folders?collectionId=${ fixture.collectionId }&path=mount/fresh`, 'DELETE')).status).toBe(204);
    expect((await fixture.pool.query("SELECT count(*)::int AS n FROM file_folders WHERE collection_id=$1 AND path LIKE 'mount/fresh%'", [fixture.collectionId])).rows[0].n).toBe(0);
  });

  it('replaces a file with another file\'s content and trashes the source', async() => {
    // risk: irreversible write — replace must carry the source bytes and retire the source exactly once.
    const target = await fixture.createFile('mount/target.bin'); const source = await fixture.createFile('mount/source.bin');
    expect(await fixture.request(`/v1/fuse/files/${ target }/replace`, 'POST', { body: { sourceFileId: target } })).toMatchObject({ status: 400, body: { error: 'replacement source must differ from target' } });
    const endpoint = `/v1/fuse/files/${ target }/replace`;
    const old = (await current(target)).current_version_id;
    const sourceVersionId = (await current(source)).current_version_id;
    const latest = await write(target, old, 'body of mount/target.bin', 'new target');
    expect(latest.status).toBe(200);
    const replace = (base:string) => fixture.request(endpoint, 'POST', { body: { sourceFileId: source, sourceVersionId }, headers: { 'if-match': `"${ base }"` } });
    expect((await replace(old)).status).toBe(409);
    expect((await current(source)).deleted_at).toBeNull();
    const replaced = await replace(latest.body.versionId);
    expect(replaced).toMatchObject({ status: 200, body: { id: target, path: 'mount/target.bin' } });
    expect((await fixture.request(`/v1/fuse/files/${ target }/content`)).body).toBe('body of mount/source.bin');
    expect((await current(source)).deleted_at).not.toBeNull();
  });

  it('restores history only on the head displayed to the caller', async() => {
    // risk: data loss — restore must not silently supersede a write since selection.
    const id = await fixture.createFile('mount/restore.md');
    const initial = (await current(id)).current_version_id;
    const updated = await write(id, initial, 'body of mount/restore.md', 'later');
    const restore = (expectedVersionId?:string) => fixture.request(`/v1/files/${ id }/restore`, 'POST', {
      body: { versionId: initial, expectedVersionId },
    });
    expect((await restore(initial)).status).toBe(409);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('later');
    const result = await restore(updated.body.versionId);
    expect(result.status).toBe(200);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('body of mount/restore.md');
  });

  it('admits only one concurrent write of the same metadata row revision', async() => {
    // risk: stale metadata changes must not replace unrelated values or advance revision.
    const path='metadata-race/doc.txt';
    const targetId=await fixture.createFile(path);
    const replies=await Promise.all(['a','b'].map(key=>fixture.request('/v1/fuse/metadata/cas','PUT',{
      body:{ collectionId:fixture.collectionId, path, targetId, baseRevision:0, set:{ [key]:true } },
    })));
    expect(replies.map(reply=>reply.status).sort()).toEqual([200,409]);
    const read=await fixture.request(`/v1/fuse/metadata?collectionId=${ fixture.collectionId }&path=${ path }`);
    expect(read.body).toMatchObject({ id:targetId, revision:1, metadata:replies[0].status===200?{ a:true }:{ b:true } });
  });

  it('writes revision-checked metadata, audits each changed key and lists a folder\'s child metadata', async() => {
    // risk: permissions / data accuracy — agents may not set approval fields; stale revisions are refused.
    const targetId = await fixture.createFile('meta/doc.txt');
    const put = (body:Record<string, unknown>, token?:string) => fixture.request('/v1/fuse/metadata', 'PUT', { body: { collectionId: fixture.collectionId, path: 'meta/doc.txt', targetId, ...body }, ...(token ? { token } : {}) });
    expect(await put({ set: { status: 'draft' }, baseRevision: 0 })).toMatchObject({ status: 200, body: { revision: 1, metadata: { status: 'draft' } } });
    expect(await put({ set: { status: 'final' }, baseRevision: 0 })).toMatchObject({ status: 409, body: { error: 'metadata revision changed' } });
    expect(await put({ set: { approvedBy: 'x' } }, fixture.token({ agent_id: 'agent-m', job_id: 'job-m' }))).toMatchObject({ status: 403 });
    expect(await put({ unset: ['status'], set: { owner: 'me' }, baseRevision: 1 })).toMatchObject({ status: 200, body: { revision: 2, metadata: { owner: 'me' } } });
    expect((await fixture.pool.query("SELECT details->>'key' AS key FROM audit_log WHERE action='metadata-set' AND details->>'path'='meta/doc.txt' ORDER BY id", [])).rows.map(row => row.key)).toEqual(['status', 'owner', 'status']);
    // Regression: the child-listing offset must bind as an integer (substring(path from $3::int)); untyped it resolved
    // to the regex form substring(text,text) and every child was filtered out. Grandchildren and bare files stay out.
    await fixture.createFile('meta/plain.txt');
    const deepId = await fixture.createFile('meta/sub/deep.txt');
    expect((await fixture.request('/v1/fuse/metadata', 'PUT', { body: { collectionId: fixture.collectionId, path: 'meta/sub/deep.txt', targetId: deepId, baseRevision: 0, set: { owner: 'deep' } } })).status).toBe(200);
    const listed = await fixture.request(`/v1/fuse/folder-metadata?collectionId=${ fixture.collectionId }&path=meta`);
    expect(listed.status).toBe(200);
    expect(listed.body.files).toEqual({ 'doc.txt': { owner: 'me' } });
    expect(await fixture.request(`/v1/fuse/folder-metadata?collectionId=${ fixture.collectionId }&path=meta/doc.txt`)).toMatchObject({ status: 400, body: { error: 'path is not a folder' } });
    expect(await fixture.request(`/v1/fuse/metadata?collectionId=${ fixture.collectionId }&path=meta/missing.txt`)).toMatchObject({ status: 404, body: { error: 'Files path not found' } });
  });

  // Story: An agent's edit through the Files mount is saved even when the writer sent no base version, so changed agent files reach Files again.
  // Asked: 2026-12-16 2:14 PM · Source: Sulla Desktop chat, "agent edits reaching Files is VITAL" (PR #4048)
  // Catches: a buffered or streamed mount write with no If-Match answering 428 (or dropping the bytes) instead of saving a new version on the current head.
  it('saves a buffered and a streamed mount write with no If-Match as a new version on the current head', async() => {
    const id = await fixture.createFile('mount/nobase.txt'); const v1 = (await current(id)).current_version_id;
    const buffered = await fixture.request(`/v1/fuse/files/${ id }/content`, 'PUT', { body: Buffer.from('buffered, no base'), headers: { 'content-type': 'text/plain' } });
    expect(buffered.status).toBe(200);
    const v2 = (await current(id)).current_version_id;
    expect(v2).toBe(buffered.body.versionId);
    expect(v2).not.toBe(v1);
    expect((await versionRow(v2)).parent_version_id).toBe(v1);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('buffered, no base');
    const streamed = await fixture.request(`/v1/fuse/files/${ id }/content/stream`, 'PUT', { body: Buffer.from('streamed, no base'), headers: { 'content-type': 'text/plain' } });
    expect(streamed.status).toBe(200);
    const v3 = (await current(id)).current_version_id;
    expect(v3).toBe(streamed.body.versionId);
    expect((await versionRow(v3)).parent_version_id).toBe(v2);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('streamed, no base');
  });

  // Story: A mount write that names a stale base still gets 409, identical content is a no-op, and a malformed base gets 400.
  // Asked: 2026-12-16 2:14 PM · Source: Sulla Desktop chat (PR #4048)
  // Catches: the opt-in conflict check disappearing, a rewrite of the same bytes piling up versions, or a garbage If-Match being accepted as "no base".
  it('keeps the stale-base 409, treats identical content as a no-op and rejects a malformed base with 400', async() => {
    const id = await fixture.createFile('mount/rules.txt'); const v1 = (await current(id)).current_version_id;
    const put = (headers:Record<string, string>, text:string) => fixture.request(`/v1/fuse/files/${ id }/content`, 'PUT', { body: Buffer.from(text), headers: { 'content-type': 'text/plain', ...headers } });
    const saved = await put({}, 'first');
    expect(saved.status).toBe(200);
    const head = (await current(id)).current_version_id;
    const versions = await versionCount(id);
    expect((await put({ 'if-match': `"${ v1 }"` }, 'other')).status).toBe(409);
    expect((await put({ 'if-match': `"${ randomUUID() }"` }, 'other')).status).toBe(409);
    expect((await put({ 'if-match': '"not-a-version"' }, 'other')).status).toBe(400);
    expect((await put({ 'if-match': `"${ head }"`, 'x-sulla-source-hash': 'nothex' }, 'other')).status).toBe(400);
    expect((await put({}, 'first')).status).toBe(200);
    expect((await current(id)).current_version_id).toBe(head);
    expect(await versionCount(id)).toBe(versions);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('first');
  });

  // Story: An upload and an agent write with no base version are saved as a new version on the head, so nothing a user or agent saves is refused.
  // Asked: 2026-12-16 2:14 PM · Source: Sulla Desktop chat (PR #4048)
  // Catches: upload of an existing path answering 428 instead of saving on the head.
  it('saves an upload over an existing path with no base as a new version', async() => {
    const path = 'mount/upload-nobase.txt';
    const id = await fixture.createFile(path); const v1 = (await current(id)).current_version_id;
    const saved = await fixture.request(`/v1/files/upload?collectionId=${ fixture.collectionId }&path=${ encodeURIComponent(path) }`, 'PUT', { body: Buffer.from('uploaded, no base') });
    expect(saved.status).toBe(201);
    const head = (await current(id)).current_version_id;
    expect(head).not.toBe(v1);
    expect((await versionRow(head)).parent_version_id).toBe(v1);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('uploaded, no base');
  });

  // Story: Saving over an existing document through the mount (editor temp file renamed over it) saves via replace, keeping the target's history.
  // Asked: 2026-12-16 2:14 PM · Source: Sulla Desktop chat (PR #4048)
  // Catches: replace answering 428 without a base, or losing the target's previous version.
  it('replaces a file with no target or source base as a new version on the target head', async() => {
    const target = await fixture.createFile('mount/rn-target.txt'); const source = await fixture.createFile('mount/rn-source.txt');
    const old = (await current(target)).current_version_id;
    const replaced = await fixture.request(`/v1/fuse/files/${ target }/replace`, 'POST', { body: { sourceFileId: source } });
    expect(replaced).toMatchObject({ status: 200, body: { id: target, path: 'mount/rn-target.txt' } });
    expect((await current(target)).current_version_id).toBe(replaced.body.versionId);
    expect((await versionRow(replaced.body.versionId)).parent_version_id).toBe(old);
    expect((await fixture.request(`/v1/fuse/files/${ target }/content`)).body).toBe('body of mount/rn-source.txt');
    expect((await current(source)).deleted_at).not.toBeNull();
    const other = await fixture.createFile('mount/rn-source2.txt');
    expect((await fixture.request(`/v1/fuse/files/${ target }/replace`, 'POST', { body: { sourceFileId: other, sourceVersionId: 'bad' } })).status).toBe(400);
    expect((await fixture.request(`/v1/fuse/files/${ target }/replace`, 'POST', { body: { sourceFileId: other }, headers: { 'if-match': `"${ old }"` } })).status).toBe(409);
    expect((await current(other)).deleted_at).toBeNull();
  });

  // Story: Restoring an old version works without naming the displayed head, and a stale named head still gets 409.
  // Asked: 2026-12-16 2:14 PM · Source: Sulla Desktop chat (PR #4048)
  // Catches: restore answering 428 without expectedVersionId, or the restore overwriting history instead of adding a version.
  it('restores a version with no expected head as a new version on the current head', async() => {
    const id = await fixture.createFile('mount/restore-nobase.md');
    const initial = (await current(id)).current_version_id;
    const updated = await write(id, initial, 'body of mount/restore-nobase.md', 'later');
    const restore = (body:object) => fixture.request(`/v1/files/${ id }/restore`, 'POST', { body: { versionId: initial, ...body } });
    expect((await restore({ expectedVersionId: 'nope' })).status).toBe(400);
    expect((await restore({ expectedVersionId: initial })).status).toBe(409);
    const result = await restore({});
    expect(result.status).toBe(200);
    const head = (await current(id)).current_version_id;
    expect(head).not.toBe(updated.body.versionId);
    expect((await versionRow(head)).parent_version_id).toBe(updated.body.versionId);
    expect((await fixture.request(`/v1/fuse/files/${ id }/content`)).body).toBe('body of mount/restore-nobase.md');
  });

  // Story: Metadata can be set through the mount with no target id or revision; a stale named revision or target still gets 409 and a malformed one 400.
  // Asked: 2026-12-16 2:14 PM · Source: Sulla Desktop chat (PR #4048)
  // Catches: metadata write answering 428 without baseRevision/targetId, or the opt-in check being dropped.
  it('writes metadata with no base revision or target, keeping the stale-409 and malformed-400', async() => {
    const targetId = await fixture.createFile('meta/nobase.txt');
    const put = (body:Record<string, unknown>) => fixture.request('/v1/fuse/metadata', 'PUT', { body: { collectionId: fixture.collectionId, path: 'meta/nobase.txt', ...body } });
    expect(await put({ set: { status: 'draft' } })).toMatchObject({ status: 200, body: { revision: 1, metadata: { status: 'draft' } } });
    expect(await put({ unset: ['status'], set: { owner: 'me' } })).toMatchObject({ status: 200, body: { revision: 2, metadata: { owner: 'me' } } });
    expect(await put({ set: { owner: 'stale' }, baseRevision: 0 })).toMatchObject({ status: 409, body: { error: 'metadata revision changed' } });
    expect((await put({ set: { owner: 'stale' }, targetId: randomUUID() })).status).toBe(409);
    expect((await put({ set: { owner: 'x' }, baseRevision: -1 })).status).toBe(400);
    expect((await put({ set: { owner: 'x' }, baseRevision: 'one' })).status).toBe(400);
    expect((await put({ set: { owner: 'x' }, targetId: 'not-an-id' })).status).toBe(400);
    expect(await put({ set: { owner: 'named' }, targetId, baseRevision: 2 })).toMatchObject({ status: 200, body: { revision: 3, metadata: { owner: 'named' } } });
  });
});
