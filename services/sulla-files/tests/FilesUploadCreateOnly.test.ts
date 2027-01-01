// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: files/spreadsheet_create never overwrites anything. Its upload is create-only: a file or folder
// already at the path is refused with 409, and two creates racing for one path leave exactly one file
// with one version and the winner's bytes.
// Asked: 2026-12-31 · Source: epic "Spreadsheets agent recalc + grid UX" (#5016), spreadsheet_create story.
// Catches: a createOnly upload that silently adds a version to an existing file, replaces a folder, or
// lets two concurrent creates both write.
// Real app + real Postgres: occupancy is checked under the namespace lock in FileContentWriteRoutes.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { databaseUrl, FilesRoutesFixture } from './FilesAppFixture.js';

vi.mock('@aws-sdk/client-s3', () => ({ S3Client:class {}, PutObjectCommand:class {}, GetObjectCommand:class {}, HeadObjectCommand:class {}, DeleteObjectCommand:class {}, ListObjectsV2Command:class {} }));

describe.skipIf(!databaseUrl)('Files create-only upload (real app, real Postgres)', () => {
  const fixture = new FilesRoutesFixture();

  beforeAll(() => fixture.start(), 30_000);
  afterAll(() => fixture.stop());

  const createOnly = (path:string, body:string, flag = 'true') => fixture.request(
    `/v1/files/upload?collectionId=${ fixture.collectionId }&path=${ encodeURIComponent(path) }&createOnly=${ flag }&message=${ encodeURIComponent('Created spreadsheet with agent tool') }`,
    'PUT',
    { body: Buffer.from(body), headers: { 'content-type': 'text/csv', 'x-sulla-expected-bytes': String(Buffer.byteLength(body)) } },
  );
  const read = async(id:string) => (await fixture.request(`/v1/fuse/files/${ id }/content`)).body;
  const versions = async(path:string) => (await fixture.pool.query(
    'SELECT count(v.id)::int AS n FROM files f JOIN file_versions v ON v.file_id=f.id WHERE f.collection_id=$1 AND f.path=$2 AND f.deleted_at IS NULL',
    [fixture.collectionId, path],
  )).rows[0].n as number;
  const filesAt = async(path:string) => (await fixture.pool.query(
    'SELECT count(*)::int AS n FROM files WHERE collection_id=$1 AND path=$2 AND deleted_at IS NULL',
    [fixture.collectionId, path],
  )).rows[0].n as number;

  it('creates a new file at a free path', async() => {
    // risk: irreversible write — the happy path must still create exactly one file and version
    const created = await createOnly('sheets/new.csv', 'a,b\n1,2\n');

    expect(created.status).toBe(201);
    expect(await read(created.body.id)).toBe('a,b\n1,2\n');
    expect(await versions('sheets/new.csv')).toBe(1);
  });

  it('refuses an occupied file path with 409 and leaves its bytes and history untouched', async() => {
    // risk: data loss — create-only must never add a version over someone's file
    const existingId = await fixture.createFile('sheets/taken.csv');
    const before = await read(existingId);
    const refused = await createOnly('sheets/taken.csv', 'overwritten!');

    expect(refused).toMatchObject({ status: 409, body: { code: 'FILE_ALREADY_EXISTS' } });
    expect(await read(existingId)).toBe(before);
    expect(await versions('sheets/taken.csv')).toBe(1);
  });

  it('refuses a path that is an existing folder with 409', async() => {
    // risk: data loss — a file must not be created over (or in place of) a folder
    expect((await fixture.request('/v1/fuse/folders', 'POST', { body: { collectionId: fixture.collectionId, path: 'sheets/archive' } })).status).toBe(201);
    const refused = await createOnly('sheets/archive', 'x');

    expect(refused).toMatchObject({ status: 409, body: { code: 'FILE_ALREADY_EXISTS' } });
    expect(await filesAt('sheets/archive')).toBe(0);
  });

  it('lets exactly one of several racing creates win; the rest get 409 and nothing else is written', async() => {
    // risk: data accuracy — concurrent agents must not both "create" the same spreadsheet
    const bodies = Array.from({ length: 5 }, (_, index) => `racer ${ index }\n`);
    const replies = await Promise.all(bodies.map(body => createOnly('sheets/race.csv', body)));
    const winners = replies.filter(reply => reply.status === 201);
    const losers = replies.filter(reply => reply.status !== 201);

    expect(winners).toHaveLength(1);
    expect(losers.map(reply => reply.status)).toEqual([409, 409, 409, 409]);
    expect(await filesAt('sheets/race.csv')).toBe(1);
    expect(await versions('sheets/race.csv')).toBe(1);
    expect(bodies).toContain(await read(winners[0].body.id));
  }, 30_000);

  it('rejects a malformed createOnly flag instead of guessing', async() => {
    // risk: data loss — an unrecognised flag must not fall back to an overwriting upload
    expect((await createOnly('sheets/flag.csv', 'x', 'yes')).status).toBe(400);
    expect(await filesAt('sheets/flag.csv')).toBe(0);
  });
});
