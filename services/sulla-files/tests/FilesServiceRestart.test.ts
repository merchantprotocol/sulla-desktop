// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueCapabilityToken } from '../src/auth.js';
import { migrate } from '../src/db.js';

class FilesRestartFixture {
  readonly collectionId = randomUUID();
  private readonly schema = `files_restart_${ randomUUID().replaceAll('-', '') }`;
  private readonly admin:pg.Pool;
  private pool?:pg.Pool;
  private root?:string;
  private child?:ChildProcess;
  private port?:number;

  constructor(private readonly databaseUrl:string) {
    this.admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  }

  async provision():Promise<void> {
    await this.admin.query(`CREATE SCHEMA "${ this.schema }"`);
    this.pool = new pg.Pool({ connectionString: this.databaseUrl, max: 1, options: `-csearch_path=${ this.schema },public` });
    await migrate(this.pool);
    await this.pool.query(`INSERT INTO collections
      (id,owner_user_id,name,kind,home,encrypted_data_key,dedup_key_ciphertext,retention_policy,published,legacy_source,explorer_path)
      VALUES($1,'restart-user','Files','knowledge','desktop-only','{}','{}','{}',TRUE,FALSE,'restart-test')`, [this.collectionId]);
    this.root = await mkdtemp(join(tmpdir(), 'sulla-files-restart-'));
    await mkdir(join(this.root, 'files'));
    await mkdir(join(this.root, 'chunks'));
  }

  async launch():Promise<number> {
    if (!this.root || this.child) throw new Error('Expected provisioned storage and no running Files child');
    const child = this.child = fork(fileURLToPath(new URL('./support/FilesRestartService.ts', import.meta.url)), {
      execArgv: ['--import', 'tsx'],
      env: { TEST_DATABASE_URL: this.databaseUrl, TEST_SCHEMA: this.schema, TEST_COLLECTION_ID: this.collectionId, TEST_STORAGE_ROOT: this.root },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const startup = new AbortController();
    const timer = setTimeout(() => startup.abort(), 15_000);
    try {
      this.port = await Promise.race([
        once(child, 'message', { signal: startup.signal }).then(([port]) => {
          if (typeof port !== 'number') throw new Error('Files restart child did not return a port');
          return port;
        }),
        once(child, 'exit', { signal: startup.signal }).then(([code, signal]) => {
          throw new Error(`Files restart child exited before readiness (${ code ?? signal })`);
        }),
      ]);
      if (!child.pid) throw new Error('Files restart child has no PID');
      return child.pid;
    } finally {
      clearTimeout(timer);
      startup.abort();
    }
  }

  async stop():Promise<void> {
    this.port = undefined;
    const child = this.child;
    if (!child) return;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(5_000) });
      child.kill('SIGKILL');
      await exited;
    }
    this.child = undefined;
  }

  async dispose():Promise<void> {
    try {
      await this.stop();
    } finally {
      try {
        await this.pool?.end();
        await this.admin.query(`DROP SCHEMA IF EXISTS "${ this.schema }" CASCADE`);
      } finally {
        await this.admin.end();
        if (this.root) await rm(this.root, { recursive: true, force: true });
      }
    }
  }

  request(path:string, method = 'GET', body?:Uint8Array<ArrayBuffer>):Promise<Response> {
    if (!this.port) throw new Error('Files restart child is not listening');
    const token = issueCapabilityToken({ sub: 'restart-user', device_id: 'restart-client', scopes: ['files/*'] }, Buffer.alloc(32, 7));
    return fetch(`http://127.0.0.1:${ this.port }${ path }`, {
      method, body, signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${ token }`, 'x-sulla-files-token': 'test-local', ...(body && { 'content-type': 'text/plain' }) },
    });
  }

  async history(fileId:string):Promise<Record<string, string | null>> {
    if (!this.pool) throw new Error('Files restart database is not provisioned');
    const { rows } = await this.pool.query<{ id:string; parent_version_id:string | null }>(
      'SELECT id,parent_version_id FROM file_versions WHERE file_id=$1', [fileId]);
    return Object.fromEntries(rows.map(row => [row.id, row.parent_version_id]));
  }
}

const databaseUrl = process.env.SULLA_FILES_TEST_DATABASE_URL ?? '';

describe.skipIf(!databaseUrl)('Files compare-and-swap across service process death', () => {
  const fixture = new FilesRestartFixture(databaseUrl);
  beforeAll(() => fixture.provision(), 30_000);
  afterAll(() => fixture.dispose(), 15_000);

  it('rejects a stale large replacement, retains the committed chain, and accepts a fresh writer', async() => {
    // risk: data loss — a service restart cannot reset the version against which a large edit is checked.
    const firstPid = await fixture.launch();
    const upload = `/v1/files/upload?collectionId=${ fixture.collectionId }&path=restart-proof.txt`;
    const baseBytes = new TextEncoder().encode('original synthetic document');
    const firstBytes = new Uint8Array(1_572_865).fill(97);
    const staleBytes = new Uint8Array(1_572_865).fill(98);
    const freshBytes = new Uint8Array(1_572_865).fill(99);
    const base = await fixture.request(upload, 'PUT', baseBytes);
    expect(base.status).toBe(201);
    const { id, current_version_id: baseVersion } = await base.json();
    expect(baseVersion).toEqual(expect.any(String));

    const first = await fixture.request(`${ upload }&baseVersionId=${ baseVersion }`, 'PUT', firstBytes);
    expect(first.status).toBe(201);
    const { current_version_id: firstVersion } = await first.json();
    expect(firstVersion).toEqual(expect.any(String));
    expect(firstVersion).not.toBe(baseVersion);

    await fixture.stop();
    expect(await fixture.launch()).not.toBe(firstPid);

    const stale = await fixture.request(`${ upload }&baseVersionId=${ baseVersion }`, 'PUT', staleBytes);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'VERSION_CONFLICT', currentVersionId: firstVersion });

    const read = await fixture.request(`/v1/fuse/files/${ id }/content`);
    expect(read.status).toBe(200);
    expect(read.headers.get('etag')).toBe(`"${ firstVersion }"`);
    expect(createHash('sha256').update(Buffer.from(await read.arrayBuffer())).digest('hex'))
      .toBe(createHash('sha256').update(firstBytes).digest('hex'));
    const original = await fixture.request(`/v1/agent-files/${ id }?versionId=${ baseVersion }`);
    expect(original.status).toBe(200);
    expect((await original.json()).content_base64).toBe(Buffer.from(baseBytes).toString('base64'));
    expect(await fixture.history(id)).toEqual({ [baseVersion]: null, [firstVersion]: baseVersion });

    const freshBase = read.headers.get('etag')!.slice(1, -1);
    const fresh = await fixture.request(`${ upload }&baseVersionId=${ freshBase }`, 'PUT', freshBytes);
    expect(fresh.status).toBe(201);
    const { current_version_id: freshVersion } = await fresh.json();
    expect(freshVersion).toEqual(expect.any(String));
    expect(freshVersion).not.toBe(firstVersion);
    expect(await fixture.history(id)).toEqual({ [baseVersion]: null, [firstVersion]: baseVersion, [freshVersion]: firstVersion });
    const latest = await fixture.request(`/v1/fuse/files/${ id }/content`);
    expect(latest.status).toBe(200);
    expect(latest.headers.get('etag')).toBe(`"${ freshVersion }"`);
    expect(createHash('sha256').update(Buffer.from(await latest.arrayBuffer())).digest('hex'))
      .toBe(createHash('sha256').update(freshBytes).digest('hex'));
  }, 60_000);
});
