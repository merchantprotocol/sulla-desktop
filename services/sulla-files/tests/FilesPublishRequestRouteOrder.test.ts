// SPDX-License-Identifier: GPL-2.0-or-later
// GET /v1/files/publish-requests must reach the publication route, not the GET /v1/files/:id file
// detail route registered by the same app (which once received "publish-requests" as a file id).
// Both blocks drive the real FilesApplication route registration over HTTP with real capability
// tokens. The first fakes only the pg pool (it records which handler's SQL ran); the second uses the
// shared real-Postgres fixture and skips unless SULLA_FILES_TEST_DATABASE_URL is set.
import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { FilesApplication } from '../src/app.js';
import { issueCapabilityToken } from '../src/auth.js';
import { databaseUrl, FilesRoutesFixture } from './FilesAppFixture.js';

vi.mock('@aws-sdk/client-s3', () => ({ S3Client:class {}, PutObjectCommand:class {}, GetObjectCommand:class {}, HeadObjectCommand:class {}, DeleteObjectCommand:class {}, ListObjectsV2Command:class {} }));

const FILE = '6c6bc5bd-80ee-492e-b090-1b2f2735dbc0';
const VERSION = '99786748-b1a9-4765-bfe7-5bd05e0f146b';
const PATH = 'Use Cases/agents/qa-chat-grok-20261117/agent.yaml';

describe('publish request listing route precedence (real app routing, recorded database)', () => {
  const signingKey = Buffer.alloc(32, 7);
  const statements:{ text:string; params:unknown[] }[] = [];
  const stored = [{ id: randomUUID(), file_id: FILE, version_id: VERSION, status: 'approved', requested_by: 'agent:qa', path: PATH, collection_id: randomUUID() }];
  const query = async(textOrConfig:any, values:unknown[] = []) => {
    const text = typeof textOrConfig === 'string' ? textOrConfig : String(textOrConfig?.text ?? '');
    const params = typeof textOrConfig === 'string' ? values : (textOrConfig?.values ?? []);
    statements.push({ text, params });
    if (/FROM files_publish_requests r JOIN files f/.test(text)) {
      const rows = stored.filter(row => row.status === params[0] && (params[1] == null || row.file_id === params[1]));
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };
  const db:any = { query, connect: async() => ({ query, release: () => undefined }), on: () => undefined, end: async() => undefined };
  let application:FilesApplication;
  let server:Server;
  let base = '';

  const token = (claims:Record<string, string> = {}) => issueCapabilityToken({ sub: 'routes-user', device_id: 'test-device', scopes: ['files/*'], ...claims }, signingKey);
  const get = (path:string, bearer:string | null = token()) => new Promise<{ status:number; body:any }>((done, reject) => {
    const request = httpRequest(new URL(path, base), { headers: bearer ? { authorization: `Bearer ${ bearer }` } : {} }, response => {
      const parts:Buffer[] = []; response.on('data', part => parts.push(Buffer.from(part)));
      response.on('end', () => { const text = Buffer.concat(parts).toString('utf8'); let body:any = text; try { body = JSON.parse(text) } catch { /* not JSON */ } done({ status: response.statusCode ?? 500, body }) });
    });
    request.on('error', reject); request.end();
  });

  beforeAll(async() => {
    const config:any = { port: 0, databaseUrl: '', chunkRoot: '/nonexistent-chunks', dataRoot: '/nonexistent', filesRoot: '/nonexistent-files', caseInsensitiveRoot: false,
      capabilitySigningKey: signingKey, mode: 'desktop', deviceId: 'local-device', userId: 'routes-user', localToken: 'test-local', cloudUrl: '', paused: true, modelDir: '/nonexistent',
      fuseExperiment: true, keyring: { unlocked: true, keys: async() => ({ data: Buffer.alloc(32, 1), dedup: Buffer.alloc(32, 2) }) }, fileRoots: [] };
    application = new FilesApplication({ db, config });
    server = createServer(application.build());
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('test server did not bind');
    base = `http://127.0.0.1:${ address.port }`;
  });
  afterAll(async() => { application?.stop(); await new Promise(done => server ? server.close(done) : done(undefined)) });

  it('lists the approved request for the exact file through the publication route', async() => {
    statements.length = 0;
    const reply = await get(`/v1/files/publish-requests?status=approved&fileId=${ FILE }`);
    expect(reply.status).toBe(200);
    expect(reply.body.requests).toEqual([expect.objectContaining({ file_id: FILE, version_id: VERSION, status: 'approved', path: PATH })]);
    // "publish-requests" is never handed to a file lookup as an id.
    expect(statements.some(statement => statement.params.includes('publish-requests'))).toBe(false);
  });

  it('returns no requests for another file', async() => {
    const reply = await get(`/v1/files/publish-requests?status=approved&fileId=${ randomUUID() }`);
    expect(reply).toEqual({ status: 200, body: { requests: [] } });
  });

  it('still refuses an agent identity (403) and a missing credential (401)', async() => {
    expect((await get(`/v1/files/publish-requests?status=approved&fileId=${ FILE }`, token({ agent_id: 'qa-agent', job_id: 'job-1' }))).status).toBe(403);
    expect((await get(`/v1/files/publish-requests?status=approved&fileId=${ FILE }`, null)).status).toBe(401);
  });

  it('still sends a file id to the file detail route', async() => {
    statements.length = 0;
    const reply = await get(`/v1/files/${ FILE }`);
    expect(reply.status).toBe(404);
    expect(statements.some(statement => statement.params.includes(FILE))).toBe(true);
    expect(statements.some(statement => /files_publish_requests/.test(statement.text))).toBe(false);
  });
});

describe.skipIf(!databaseUrl)('publish request listing route precedence (real app, real Postgres)', () => {
  const fixture = new FilesRoutesFixture();
  let fileId = '';
  let versionId = '';
  let path = '';

  beforeAll(async() => {
    await fixture.start();
    path = 'Use Cases/agents/qa-route/agent.yaml';
    fileId = await fixture.createFile(path);
    versionId = (await fixture.request(`/v1/files/${ fileId }`)).body.current_version_id;
    const requested = await fixture.request(`/v1/files/${ fileId }/versions/${ versionId }/publish-request`, 'POST', { token: fixture.token({ agent_id: 'qa-agent', job_id: 'job-1' }), body: { reason: 'route order' } });
    expect(requested.status).toBe(202);
    expect((await fixture.request(`/v1/files/publish-requests/${ requested.body.id }/approve`, 'POST', { body: {} })).status).toBe(200);
  }, 60_000);
  afterAll(() => fixture.stop());

  it('lists the approved exact file version and path for a human', async() => {
    const reply = await fixture.request(`/v1/files/publish-requests?status=approved&fileId=${ fileId }`);
    expect(reply.status).toBe(200);
    expect(reply.body.requests).toEqual([expect.objectContaining({ file_id: fileId, version_id: versionId, status: 'approved', path })]);
  });

  it('keeps the file filter, agent refusal, credential check and file detail route', async() => {
    expect(await fixture.request(`/v1/files/publish-requests?status=approved&fileId=${ randomUUID() }`)).toMatchObject({ status: 200, body: { requests: [] } });
    expect((await fixture.request(`/v1/files/publish-requests?status=approved&fileId=${ fileId }`, 'GET', { token: fixture.token({ agent_id: 'qa-agent', job_id: 'job-1' }) })).status).toBe(403);
    expect((await fixture.request(`/v1/files/publish-requests?status=approved&fileId=${ fileId }`, 'GET', { token: null })).status).toBe(401);
    expect(await fixture.request(`/v1/files/${ fileId }`)).toMatchObject({ status: 200, body: { id: fileId, path } });
  });
});

describe.skipIf(!databaseUrl)('canonical prompt receipt capability negotiation (real Files app, real Postgres)', () => {
  const fixture = new FilesRoutesFixture();
  let canonicalCollectionId = '';
  let canonicalFileId = '';
  let canonicalVersionId = '';
  let secondCanonicalFileId = '';
  let secondCanonicalVersionId = '';
  let ordinaryFileId = '';
  let ordinaryVersionId = '';

  async function addDraft(fileId:string, collectionId:string):Promise<string> {
    const versionId = (await fixture.pool.query(`INSERT INTO file_versions(file_id,chunk_collection_id,manifest_hash,size,created_by_type,created_by_id,device_id)
      VALUES($1,$2,NULL,1,'agent-run','qa-agent','test-device') RETURNING id`, [fileId,collectionId])).rows[0].id as string;
    await fixture.pool.query('UPDATE files SET current_version_id=$2 WHERE id=$1', [fileId,versionId]);
    return versionId;
  }

  async function addPromptFile(collectionId:string, path:string):Promise<{ fileId:string; versionId:string }> {
    const fileId = randomUUID();
    await fixture.pool.query(`INSERT INTO files(id,collection_id,path,created_by_type,created_by_id) VALUES($1,$2,$3,'user',$4)`,
      [fileId,collectionId,path,fixture.userId]);
    return { fileId, versionId:await addDraft(fileId,collectionId) };
  }

  beforeAll(async() => {
    await fixture.start();
    const systemCollectionId = canonicalCollectionId = randomUUID();
    await fixture.pool.query(`INSERT INTO collections(id,owner_user_id,name,kind,home,encrypted_data_key,dedup_key_ciphertext,retention_policy,
        published,legacy_source,explorer_path,system_area)
      VALUES($1,$2,'Sulla','knowledge','desktop-only','{}','{}','{}',TRUE,FALSE,$3,'sulla')`,
    [systemCollectionId,fixture.userId,`spec-sulla-${ systemCollectionId }`]);
    const canonical = await addPromptFile(systemCollectionId,'Use Cases/agents/coding-manager/prompt.md');
    canonicalFileId=canonical.fileId; canonicalVersionId=canonical.versionId;
    const second = await addPromptFile(systemCollectionId,'Use Cases/agents/coding-manager/second.md');
    secondCanonicalFileId=second.fileId; secondCanonicalVersionId=second.versionId;
    const ordinary = await addPromptFile(fixture.collectionId,'Use Cases/agents/coding-manager/prompt.md');
    ordinaryFileId=ordinary.fileId; ordinaryVersionId=ordinary.versionId;
  },60_000);
  afterAll(() => fixture.stop());

  it('negotiates exact-v1 only for the canonical prompt and keeps exact approval replay receipt-only', async() => {
    const exact = await fixture.request(`/v1/files/${ canonicalFileId }/versions/${ canonicalVersionId }/publish-request`, 'POST', {
      token:fixture.token({ agent_id:'qa-agent', job_id:'job-receipt' }), body:{ reason:'exact capability' },
      headers:{ 'x-sulla-publish-review':'locked-v1', 'x-sulla-publish-receipt':'exact-v1' },
    });
    expect(exact.status).toBe(202);
    expect(exact.headers['x-sulla-publish-review']).toBe('locked-v1');
    expect(exact.headers['x-sulla-publish-receipt']).toBe('exact-v1');
    expect(exact.body.receipt_capability).toBe('exact-v1');

    const wrongPath = await fixture.request(`/v1/files/${ secondCanonicalFileId }/versions/${ secondCanonicalVersionId }/publish-request`, 'POST', {
      token:fixture.token({ agent_id:'qa-agent', job_id:'job-receipt' }), body:{},
      headers:{ 'x-sulla-publish-review':'locked-v1', 'x-sulla-publish-receipt':'exact-v1' },
    });
    expect(wrongPath.status).toBe(202);
    expect(wrongPath.headers['x-sulla-publish-receipt']).toBeUndefined();
    expect(wrongPath.body.receipt_capability).toBeUndefined();

    const wrongCollection = await fixture.request(`/v1/files/${ ordinaryFileId }/versions/${ ordinaryVersionId }/publish-request`, 'POST', {
      token:fixture.token({ agent_id:'qa-agent', job_id:'job-receipt' }), body:{},
      headers:{ 'x-sulla-publish-review':'locked-v1', 'x-sulla-publish-receipt':'exact-v1' },
    });
    expect(wrongCollection.status).toBe(202);
    expect(wrongCollection.headers['x-sulla-publish-receipt']).toBeUndefined();
    expect(wrongCollection.body.receipt_capability).toBeUndefined();

    const noReceiptSupport = await fixture.request(`/v1/files/${ canonicalFileId }/versions/${ canonicalVersionId }/publish-request`, 'POST', {
      token:fixture.token({ agent_id:'qa-agent', job_id:'job-receipt' }), body:{},
      headers:{ 'x-sulla-publish-review':'locked-v1' },
    });
    expect(noReceiptSupport.status).toBe(202);
    expect(noReceiptSupport.headers['x-sulla-publish-receipt']).toBeUndefined();
    expect(noReceiptSupport.body.receipt_capability).toBeUndefined();

    const expectedReview = { fileId:canonicalFileId, versionId:canonicalVersionId,
      path:'Use Cases/agents/coding-manager/prompt.md', publishedVersionId:null, collectionId:canonicalCollectionId,
      activeOccurrenceId:exact.body.reviewed_occurrence_id, requestId:exact.body.id,
      decisionId:'http-decision-replay', receiptCapability:'exact-v1' };
    const receiptReadPath = '/v1/system/coding-manager-prompt/publication/receipt';
    const receiptRead = (review:Record<string, unknown>, token = fixture.token()) => fixture.request(receiptReadPath, 'POST', {
      body:{ expectedReview:review }, token, headers:{ 'x-sulla-publish-receipt':'exact-v1' },
    });
    const stateSnapshot = async() => ({
      request:(await fixture.pool.query(`SELECT status,reviewed_collection_id,reviewed_path,reviewed_published_version_id,reviewed_occurrence_id,receipt_capability
        FROM files_publish_requests WHERE id=$1`, [exact.body.id])).rows[0],
      receipts:(await fixture.pool.query('SELECT count(*)::int AS count FROM files_publish_decision_receipts WHERE request_id=$1', [exact.body.id])).rows[0].count,
      pointer:(await fixture.pool.query('SELECT published_version_id,publication_occurrence_id,draft_version_id FROM files WHERE id=$1', [canonicalFileId])).rows[0],
      audits:(await fixture.pool.query(`SELECT count(*)::int AS count FROM audit_log WHERE details->>'requestId'=$1`, [exact.body.id])).rows[0].count,
      journal:(await fixture.pool.query("SELECT count(*)::int AS count FROM journal WHERE file_id=$1 AND op='put'", [canonicalFileId])).rows[0].count,
    });
    const beforeMiss = await stateSnapshot();
    const miss = await receiptRead(expectedReview);
    expect(miss.status).toBe(200);
    expect(miss.headers['x-sulla-publish-receipt']).toBe('exact-v1');
    expect(miss.headers['cache-control']).toBe('private, no-store');
    expect(miss.body).toEqual({ protocol:'exact-v1', result:'miss' });
    expect(await stateSnapshot()).toEqual(beforeMiss);

    const missingBaseReview:Record<string, unknown> = { ...expectedReview };
    delete missingBaseReview.publishedVersionId;
    const missingBase = await receiptRead(missingBaseReview);
    expect(missingBase.status).toBe(400);
    expect(missingBase.body).not.toHaveProperty('result', 'miss');

    const nonManager = issueCapabilityToken({ sub:'unprivileged-user', device_id:'test-device', scopes:['files/*'] }, fixture.signingKey);
    const denied = await receiptRead(expectedReview, nonManager);
    expect(denied.status).toBe(403);
    expect(denied.body).not.toHaveProperty('result', 'miss');
    expect(await stateSnapshot()).toEqual(beforeMiss);

    const decisionPath = `/v1/files/publish-requests/${ exact.body.id }/approve`;
    const firstDecision = await fixture.request(decisionPath, 'POST', { body:{ expectedReview },
      headers:{ 'x-sulla-publish-receipt':'exact-v1' },
    });
    expect(firstDecision.status).toBe(200);
    expect(firstDecision.body.receipt).toMatchObject({ decision_id:'http-decision-replay', request_id:exact.body.id,
      file_id:canonicalFileId, version_id:canonicalVersionId });
    const beforeHit = await stateSnapshot();
    const hit = await receiptRead(expectedReview);
    expect(hit.status).toBe(200);
    expect(hit.headers['x-sulla-publish-receipt']).toBe('exact-v1');
    expect(hit.body).toMatchObject({ protocol:'exact-v1', result:'hit', receipt:{
      decisionId:'http-decision-replay', requestId:exact.body.id, collectionId:canonicalCollectionId,
      fileId:canonicalFileId, path:expectedReview.path, versionId:canonicalVersionId,
      reviewedPublishedVersionId:null, reviewedOccurrenceId:expectedReview.activeOccurrenceId,
    } });
    expect(hit.body).not.toHaveProperty('contentBase64');
    expect(hit.body.receipt).not.toHaveProperty('contentBase64');
    expect(await stateSnapshot()).toEqual(beforeHit);

    const counts = async() => (await fixture.pool.query(`SELECT action,count(*)::int AS count FROM audit_log
      WHERE details->>'requestId'=$1 GROUP BY action ORDER BY action`, [exact.body.id])).rows;
    const auditsBeforeReplay = await counts();
    const pointerBeforeReplay = (await fixture.pool.query('SELECT published_version_id,publication_occurrence_id,draft_version_id FROM files WHERE id=$1', [canonicalFileId])).rows[0];
    const journalBeforeReplay = (await fixture.pool.query("SELECT count(*)::int AS count FROM journal WHERE file_id=$1 AND op='put'", [canonicalFileId])).rows[0].count;

    const replay = await fixture.request(decisionPath, 'POST', { body:{ expectedReview },
      headers:{ 'x-sulla-publish-receipt':'exact-v1' },
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replay).toBe(true);
    expect(replay.body.receipt).toMatchObject({ decisionId:'http-decision-replay', requestId:exact.body.id,
      fileId:canonicalFileId, versionId:canonicalVersionId });
    expect(await counts()).toEqual(auditsBeforeReplay);
    expect((await fixture.pool.query('SELECT published_version_id,publication_occurrence_id,draft_version_id FROM files WHERE id=$1', [canonicalFileId])).rows[0]).toEqual(pointerBeforeReplay);
    expect((await fixture.pool.query("SELECT count(*)::int AS count FROM journal WHERE file_id=$1 AND op='put'", [canonicalFileId])).rows[0].count).toBe(journalBeforeReplay);
  });
});
