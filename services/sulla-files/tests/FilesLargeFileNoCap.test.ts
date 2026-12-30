// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: Jonathon can keep recordings of any length in Files and open them from the mount, so the old
// 64 MiB cap must be gone: a file larger than 64 MiB can be written, and read back end to end in ranges.
// Asked: 2026-12-29 8:05 PM · Source: chat with the Product Owner ("remove the 72mb cap"), epic "Recordings agents can open and edit"
// Catches: a 413 on a write past 64 MiB; a read route that ignores Range (whole file in one body) or serves wrong bytes past the 64 MiB boundary.
// Real app + real Postgres is needed because the cap lives in the route/stream layer, not in a helper.
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { databaseUrl, FilesRoutesFixture } from './FilesAppFixture.js';

vi.mock('@aws-sdk/client-s3', () => ({ S3Client:class {}, PutObjectCommand:class {}, GetObjectCommand:class {}, HeadObjectCommand:class {}, DeleteObjectCommand:class {}, ListObjectsV2Command:class {} }));

const MIB = 1024 * 1024;
const SIZE = 64 * MIB + 3 * MIB + 17; // past the old cap, not chunk-aligned
const BOUNDARY = 64 * MIB;

function synthetic(size:number):Buffer {
  const out = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + (i >>> 16)) & 0xff;
  return out;
}

describe.skipIf(!databaseUrl)('Files has no 64 MiB file cap (real app, real Postgres)', () => {
  const fixture = new FilesRoutesFixture();
  const data = synthetic(SIZE);
  let fileId = '';

  const raw = (method:string, path:string, headers:Record<string, string>, body?:Buffer) => new Promise<{ status:number; headers:Record<string, any>; body:Buffer }>((done, reject) => {
    const base = (fixture as any).baseUrl as string;
    const req = httpRequest(new URL(path, base), { method, headers: { 'x-sulla-files-token': 'test-local', authorization: `Bearer ${ fixture.token() }`, ...(body ? { 'content-length': String(body.length) } : {}), ...headers } }, response => {
      const parts:Buffer[] = []; response.on('data', part => parts.push(Buffer.from(part)));
      response.on('end', () => done({ status: response.statusCode ?? 500, headers: response.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });

  beforeAll(async() => {
    await fixture.start();
    fileId = await fixture.createFile('recordings/large-session.mp4');
  }, 60_000);
  afterAll(() => fixture.stop());

  it('accepts a write larger than 64 MiB', async() => {
    const put = await raw('PUT', `/v1/fuse/files/${ fileId }/content/stream`, { 'content-type': 'application/octet-stream' }, data);
    expect(put.status).toBe(200);
    expect(JSON.parse(put.body.toString()).size).toBe(SIZE);
  }, 120_000);

  it('serves byte ranges across the old 64 MiB boundary with the right bytes', async() => {
    for (const [start, end] of [[0, 15], [BOUNDARY - 8, BOUNDARY + 8], [SIZE - 10, SIZE - 1]]) {
      const reply = await raw('GET', `/v1/fuse/files/${ fileId }/content`, { range: `bytes=${ start }-${ end }` });
      expect(reply.status).toBe(206);
      expect(reply.headers['content-range']).toBe(`bytes ${ start }-${ end }/${ SIZE }`);
      expect(reply.body.equals(data.subarray(start, end + 1))).toBe(true);
    }
  }, 120_000);

  it('reads the whole file back intact by walking 8 MiB ranges', async() => {
    const hash = createHash('sha256'); let total = 0;
    for (let start = 0; start < SIZE; start += 8 * MIB) {
      const end = Math.min(SIZE, start + 8 * MIB) - 1;
      const reply = await raw('GET', `/v1/fuse/files/${ fileId }/content`, { range: `bytes=${ start }-${ end }` });
      expect(reply.status).toBe(206);
      hash.update(reply.body); total += reply.body.length;
    }
    expect(total).toBe(SIZE);
    expect(hash.digest('hex')).toBe(createHash('sha256').update(data).digest('hex'));
  }, 180_000);

  it('answers a range past the end with 416 instead of hanging or returning the file', async() => {
    const reply = await raw('GET', `/v1/fuse/files/${ fileId }/content`, { range: `bytes=${ SIZE + 5 }-${ SIZE + 10 }` });
    expect(reply.status).toBe(416);
  });

  // Catches: a stale mount handle reading a newer version's bytes (the FUSE client maps this 412 to ESTALE) or a valid pin being refused.
  it('honors If-Match: the current version is served, a stale one gets 412 with the current ETag', async() => {
    const head = await raw('GET', `/v1/fuse/files/${ fileId }/content`, { range: 'bytes=0-3' });
    const etag = head.headers.etag as string;
    expect(etag).toMatch(/^"[0-9a-f-]{36}"$/);
    const pinned = await raw('GET', `/v1/fuse/files/${ fileId }/content`, { range: 'bytes=0-3', 'if-match': etag });
    expect(pinned.status).toBe(206);
    const stale = await raw('GET', `/v1/fuse/files/${ fileId }/content`, { range: 'bytes=0-3', 'if-match': '"00000000-0000-4000-8000-000000000000"' });
    expect(stale.status).toBe(412);
    expect(stale.headers.etag).toBe(etag);
  });
});
