// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { TeamsAgentDraftWriter } from './TeamsAgentDraftWriter.ts';

const fileId = '10000000-0000-4000-8000-000000000001';
const published = '20000000-0000-4000-8000-000000000002';
const draft = '30000000-0000-4000-8000-000000000003';
const someoneElses = '40000000-0000-4000-8000-000000000004';
const manifest = {
  apiVersion:'sulla/v3', kind:'Agent', metadata:{ slug:'lead', title:'Lead' }, custom:{ retain:true },
  spec:{ prompt:'Do not rewrite this.\n', directory:{ canCall:['old'], future:true }, enabled:false, provider:'old', model:'old-model',
    models:{ tiers:[{ candidates:[{ provider:'old', model:'old-model' }] }] }, config:{ other:true } },
};

class FilesFixture {
  posts = [];
  versions = new Map();
  beforePost;
  loseResponse = false;

  constructor(name = 'agent.json', content = JSON.stringify(manifest)) {
    this.path = `Use Cases/agents/lead/${ name }`;
    this.row = { id:fileId, collection_id:'home', path:this.path, mime:'text/plain', current_version_id:published, published_version_id:published };
    this.versions.set(published, content);
  }

  edit(changes, overrides = {}) {
    return new TeamsAgentDraftWriter(this, endpoint => this.local(endpoint)).write({
      source:{ slug:'lead', fileId, publishedVersionId:published }, expectedVersionId:published, idempotencyKey:'intent-1', changes, ...overrides,
    });
  }

  concurrent(content, id = someoneElses) {
    this.versions.set(id, content);
    this.row = { ...this.row, current_version_id:id, draft_version_id:id,
      version:{ id, parent_version_id:published, created_by_type:'user', created_by_id:'owner', publication_status:'draft' } };
  }

  async local(endpoint) {
    assert.equal(endpoint, '/v1/local/system-areas');
    return Response.json([{ id:'home', systemArea:'sulla' }]);
  }

  async request(endpoint, init, options) {
    const url = new URL(endpoint, 'https://files.invalid');
    if (url.pathname === '/v1/files') {
      assert.equal(url.searchParams.get('collectionId'), 'home');
      assert.equal(url.searchParams.get('path'), 'Use Cases/agents/lead');
      return Response.json(this.hidden ? [] : [this.row]);
    }
    if (url.pathname === `/v1/files/${ fileId }`) return Response.json(this.row);
    if (url.pathname === `/v1/files/${ fileId }/preview`) {
      const content = this.versions.get(url.searchParams.get('versionId'));
      return new Response(content ?? null, { status:content === undefined ? 404 : 200 });
    }
    assert.equal(endpoint, '/v1/agent-files');
    assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body);
    this.posts.push(body);
    this.beforePost?.();
    if (body.fileId !== fileId || (body.expectedVersionId !== undefined && body.expectedVersionId !== this.row.current_version_id) ||
        body.path !== this.path || body.collectionId !== 'home' || this.row.deleted_at) return new Response(null, { status:409 });
    this.concurrent(body.content, draft);
    this.row.version.parent_version_id = body.expectedVersionId;
    this.row.version.created_by_type = 'agent';
    this.row.version.created_by_id = options?.authority?.agentId;
    this.row.version.message = body.message;
    if (this.loseResponse) throw new Error('response lost after commit');
    return Response.json({ fileId, versionId:draft, path:this.path, collectionId:'home' }, { status:201 });
  }
}

test('writes exact intent as a draft and returns the exact file/version pair', async() => {
  // risk: corruption of prompt, unknown fields, or live runtime settings
  const files = new FilesFixture('agent.json', JSON.stringify(manifest).replace('"retain":true', '"retain":9007199254740999,"huge":1e9999'));
  const result = await files.edit({ enabled:true, canCall:['new', 'old'], model:{ provider:'openai', model:'gpt-6.2-sol' } });
  assert.deepEqual(result, { status:'draft', fileId, versionId:draft });
  assert.equal(files.row.published_version_id, published);
  const text = files.versions.get(draft);
  assert.match(text, /9007199254740999/);
  assert.match(text, /1e9999/);
  assert.deepEqual(JSON.parse(text).spec, {
    prompt:manifest.spec.prompt, enabled:true, directory:{ future:true, canCall:['new','old'] }, config:{ other:true },
    modelChoice:{ mode:'pin', provider:'openai', model:'gpt-6.2-sol' },
  });
  assert.match(files.posts[0].idempotencyKey, /^teams:[a-f0-9]{64}$/);
});

test('legacy YAML preserves its prompt, unknown keys and wildcard semantics', async() => {
  // risk: legacy permissions or prompts change unintentionally
  const files = new FilesFixture('agent.yml', 'slug: lead\nname: Lead\nsystemPrompt: |\n  Keep this.\ncanCall: [old]\ncustom: { enabled: false }\n');
  await files.edit({ enabled:false, canCall:['*'] });
  assert.deepEqual(parse(files.versions.get(draft)), {
    slug:'lead', name:'Lead', systemPrompt:'Keep this.\n', canCall:['*'], enabled:false, custom:{ enabled:false },
  });
});

test('writes explicit enable intent when a legacy manifest omits enabled', async() => {
  // risk: silently leaving a disabled runtime agent off
  const legacy = { slug:'lead', systemPrompt:'Keep this.', custom:{ enabled:false, tags:['keep'] } };
  const files = new FilesFixture('agent.yml', JSON.stringify(legacy));
  assert.deepEqual(await files.edit({ enabled:true }), { status:'draft', fileId, versionId:draft });
  assert.deepEqual(parse(files.versions.get(draft)), { ...legacy, enabled:true });
  assert.equal(files.row.published_version_id, published);
  assert.deepEqual(await files.edit({ enabled:true }, { expectedVersionId:draft }), { status:'unchanged' });
  assert.equal(files.posts.length, 1);
});

test('declines stale and inactive anchors, malformed intents, and unchanged edits without a write', async() => {
  // risk: creating a replacement manifest or mutating an unrelated agent
  const files = new FilesFixture();
  assert.deepEqual(await files.edit({ enabled:false, canCall:['old'] }), { status:'unchanged' });
  await assert.rejects(files.edit({ enabled:true }, { source:{ slug:'lead', fileId, publishedVersionId:someoneElses } }), { code:'stale-source' });
  await assert.rejects(files.edit({ canCall:['*','other'] }), { code:'invalid-intent' });
  files.hidden = true;
  await assert.rejects(files.edit({ enabled:true }), { code:'inactive-source' });
  assert.equal(files.posts.length, 0);
});

test('does not overwrite a concurrent same-field edit or rebase a stale non-overlapping edit', async() => {
  // risk: lost updates to team membership and independently edited prompts
  const files = new FilesFixture();
  const concurrent = JSON.stringify({ ...manifest, spec:{ ...manifest.spec, directory:{ canCall:['rival'] } } });
  files.beforePost = () => files.concurrent(concurrent);
  await assert.rejects(files.edit({ canCall:['new'] }), { code:'version-conflict' });
  files.beforePost = undefined;
  await assert.rejects(files.edit({ enabled:true }), { code:'version-conflict' });
  assert.equal(files.posts.length, 1);
  assert.equal(files.versions.get(someoneElses), concurrent);
  assert.equal(files.row.current_version_id, someoneElses);
});

test('recovers the same authenticated receipt after response loss but never blesses a newer draft', async() => {
  // risk: duplicate draft or submitting an unreviewed version
  const files = new FilesFixture();
  files.loseResponse = true;
  const expected = { status:'draft', fileId, versionId:draft };
  assert.deepEqual(await files.edit({ enabled:true }), expected);
  assert.deepEqual(await files.edit({ enabled:true }), expected);
  await assert.rejects(files.edit({ enabled:true }, { idempotencyKey:'other-request' }), { code:'version-conflict' });
  files.concurrent(files.versions.get(draft));
  await assert.rejects(files.edit({ enabled:true }), { code:'version-conflict' });
  assert.equal(files.posts.length, 1);
});

test('publication racing the CAS never hands a stale-source pair to the batch', async() => {
  // risk: approving a draft based on an obsolete live agent
  const files = new FilesFixture();
  files.beforePost = () => { files.row.published_version_id = someoneElses };
  await assert.rejects(files.edit({ enabled:true }), { code:'stale-source' });
});

test('an edit against the actual draft head preserves unrelated draft changes', async() => {
  // risk: overwriting a draft prompt or extensions while toggling enabled
  const files = new FilesFixture();
  files.concurrent(JSON.stringify({ ...manifest, custom:{ keep:true }, spec:{ ...manifest.spec, prompt:'New draft prompt.' } }));
  await files.edit({ enabled:true }, { expectedVersionId:someoneElses });
  const saved = JSON.parse(files.versions.get(draft));
  assert.equal(saved.spec.prompt, 'New draft prompt.');
  assert.deepEqual(saved.custom, { keep:true });
  assert.equal(saved.spec.enabled, true);
  assert.deepEqual(saved.spec.models, manifest.spec.models);
});

test('declines publishing a malformed YAML alias graph as an intent-only edit', async() => {
  // risk: indirect changes to a prompt through a shared YAML anchor
  const files = new FilesFixture('agent.yaml', 'slug: lead\nname: Lead\nsystemPrompt: &prompt Keep this.\ncustom: *prompt\n');
  await assert.rejects(files.edit({ enabled:false }), { code:'invalid-manifest' });
  assert.equal(files.posts.length, 0);
});
