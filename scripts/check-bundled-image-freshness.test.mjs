// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BundledImageFreshnessGuard,
  GhcrManifestRegistry,
  WorkflowPushPathParser,
} from './check-bundled-image-freshness.mjs';

const pinSha = 'a'.repeat(40);
const lastInputSha = 'b'.repeat(40);
const replacementSha = 'c'.repeat(40);
const headSha = 'HEAD';
const repositoryName = 'merchantprotocol/sulla-example';
const workflow = `on:
  push:
    paths:
      - 'services/sulla-example/**'
      - '.github/workflows/sulla-example-image.yml'
`;
const manifest = (tag = `sha-${ pinSha }`) => `images:\n  - { name: sulla-example, source: ghcr.io/${ repositoryName }:${ tag } }\n`;

class FakeRepository {
  constructor({
    head = headSha,
    lastInput = pinSha,
    changes = [],
    headHistory = [],
    ancestors = [[pinSha, headSha]],
  } = {}) {
    this.head = head;
    this.lastInput = lastInput;
    this.changes = changes;
    this.headHistory = headHistory;
    this.ancestors = new Set(ancestors.map(([ancestor, descendant]) => `${ ancestor}:${ descendant }`));
    this.rangeCalls = [];
    this.pathQueries = [];
  }

  commitExists() { return true }
  isAncestor(ancestor, descendant) {
    return ancestor === descendant || this.ancestors.has(`${ ancestor }:${ descendant }`);
  }
  lastCommitTouching(paths) {
    this.pathQueries.push(paths);
    return this.lastInput;
  }
  commitsBetween(from, to, paths = []) {
    this.rangeCalls.push({ from, to, paths });
    if (!paths.length) return this.headHistory;
    if (to === this.head) return this.changes;
    return this.changes.filter(change => change.sha === this.lastInput);
  }
}

class FakeRegistry {
  constructor({ published = [], tags = [] } = {}) {
    this.published = new Set(published);
    this.tags = tags;
    this.manifestQueries = [];
    this.tagListQueries = [];
  }
  async hasTag(repository, tag) {
    this.manifestQueries.push(`${ repository }:${ tag }`);
    return this.published.has(`${ repository }:${ tag }`);
  }
  async listTags(repository) {
    this.tagListQueries.push(repository);
    return this.tags;
  }
}

const makeGuard = ({ repository = new FakeRepository(), registry = new FakeRegistry(), manifestText = manifest(), workflowText = workflow } = {}) => {
  const imageName = manifestText.match(/name:\s*([\w-]+)/)?.[1] ?? 'sulla-example';
  const files = new Map([
    ['packaging/bundled-images.yaml', manifestText],
  ]);
  if (workflowText !== null) files.set(`.github/workflows/${ imageName }-image.yml`, workflowText);
  const readFile = path => {
    if (files.has(path)) return files.get(path);
    const error = new Error(`missing ${ path }`);
    error.code = 'ENOENT';
    throw error;
  };
  const output = [];
  const guard = new BundledImageFreshnessGuard({ repository, registry, readFile, log: message => output.push(message) });
  return { guard, output, repository, registry };
};

const staleChanges = [{ sha: lastInputSha, subject: 'change image inputs' }];
const pinnedTag = `sha-${ pinSha }`;

test('reads on.push.paths from both block lists and inline flow lists', () => { // risk: release integrity (workflow input drift must not be omitted)
  const block = WorkflowPushPathParser.parse(`on:\n  push:\n    paths:\n      - 'services/foo/**'\n      - .github/workflows/foo-image.yml # workflow self-trigger\n  pull_request:\n    paths: ['not/a/push/path']\n`);
  const flow = WorkflowPushPathParser.parse(`on:\n  push:\n    paths: ['services/bar/**', '.github/workflows/bar-image.yml']\n`);
  assert.deepEqual(block, ['services/foo/**', '.github/workflows/foo-image.yml']);
  assert.deepEqual(flow, ['services/bar/**', '.github/workflows/bar-image.yml']);
});

test('accepts a pin that contains the last input commit', async() => { // risk: release integrity
  const { guard, repository } = makeGuard({ repository: new FakeRepository({ lastInput: pinSha }) });
  const result = await guard.verify();
  assert.equal(result.exitCode, 0);
  assert.equal(result.results[0].status, 'OK');
  assert.deepEqual(repository.pathQueries[0], ['services/sulla-example/**', '.github/workflows/sulla-example-image.yml']);
});

test('--registry fails when a newer published sha tag includes later input changes', async() => { // risk: release integrity (prevents shipping an avoidably stale image)
  const repository = new FakeRepository({
    lastInput: lastInputSha,
    changes: staleChanges,
    headHistory: [{ sha: replacementSha, subject: 'published input update' }, ...staleChanges],
    ancestors: [[pinSha, headSha], [pinSha, replacementSha], [lastInputSha, replacementSha]],
  });
  const registry = new FakeRegistry({ published: [`${ repositoryName }:${ pinnedTag }`], tags: [`sha-${ replacementSha }`] });
  const { guard, output } = makeGuard({ repository, registry });
  const result = await guard.verify({ checkRegistry: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.results[0].status, 'STALE-BUMPABLE');
  assert.equal(result.results[0].replacementSha, replacementSha);
  assert.ok(output.some(line => line.includes(`sha-${ replacementSha }`)));
});

test('does not call a partial published image bumpable when it misses the latest input commit', async() => { // risk: prevent marking an incomplete service image as a safe replacement
  const repository = new FakeRepository({
    lastInput: lastInputSha,
    changes: staleChanges,
    headHistory: [{ sha: replacementSha, subject: 'earlier input update' }, ...staleChanges],
    ancestors: [[pinSha, headSha], [pinSha, replacementSha]],
  });
  const registry = new FakeRegistry({ published: [`${ repositoryName }:${ pinnedTag }`], tags: [`sha-${ replacementSha }`] });
  const { guard, output } = makeGuard({ repository, registry });
  const result = await guard.verify({ checkRegistry: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.results[0].status, 'STALE-UNBUILT');
  assert.ok(output.some(line => line.includes('no published sha tag contains the latest input commit')));
});

test('--registry warns without failing when changed inputs have no newer published image', async() => { // risk: local packaging remains unblocked when CI never built the image
  const repository = new FakeRepository({ lastInput: lastInputSha, changes: staleChanges });
  const registry = new FakeRegistry({ published: [`${ repositoryName }:${ pinnedTag }`], tags: [pinnedTag] });
  const { guard, output } = makeGuard({ repository, registry });
  const result = await guard.verify({ checkRegistry: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.results[0].status, 'STALE-UNBUILT');
  assert.ok(output.some(line => line.startsWith('::warning::')));
  assert.ok(output.some(line => line.includes('dispatch sulla-example-image.yml')));
});

test('offline stale images are warning-only and never query the registry', async() => { // risk: developer packaging stays offline and non-blocking
  const repository = new FakeRepository({ lastInput: lastInputSha, changes: staleChanges });
  const registry = new FakeRegistry();
  const { guard, output } = makeGuard({ repository, registry });
  const result = await guard.verify();
  assert.equal(result.exitCode, 0);
  assert.equal(result.results[0].status, 'STALE-UNVERIFIED');
  assert.ok(output.some(line => line.startsWith('::warning::')));
  assert.deepEqual(registry.manifestQueries, []);
  assert.deepEqual(registry.tagListQueries, []);
});

test('--registry fails when the pinned image tag itself is unpublished', async() => { // risk: release integrity (an app must not ship an image that cannot be pulled)
  const registry = new FakeRegistry();
  const { guard } = makeGuard({ registry });
  const result = await guard.verify({ checkRegistry: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.results[0].status, 'UNPUBLISHED');
  assert.deepEqual(registry.manifestQueries, [`${ repositoryName }:${ pinnedTag }`]);
});

test('skips mutable :latest images with a clear reason', async() => { // risk: mutable tags are intentionally outside immutable-pin freshness checks
  const { guard, repository } = makeGuard({ manifestText: manifest('latest') });
  const result = await guard.verify({ checkRegistry: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.results[0].status, 'SKIPPED');
  assert.match(result.results[0].reason, /uses mutable :latest/);
  assert.deepEqual(repository.pathQueries, []);
});

test('skips sha-pinned images without a matching image workflow', async() => { // risk: avoid false freshness claims when no build trigger is defined
  const { guard } = makeGuard({ workflowText: null });
  const result = await guard.verify();
  assert.equal(result.exitCode, 0);
  assert.equal(result.results[0].status, 'SKIPPED');
  assert.match(result.results[0].reason, /no sulla-example-image\.yml workflow/);
});

test('regression: flags the old workflows pin after #3816 input commit 63273c6', async() => { // risk: scheduled workflow routines must not ship without the merged workflow service code
  const oldWorkflowsPin = 'f12618ebd00a75030644e103dc8f4f86e5e01224';
  const workflowsInputCommit = '63273c6731245e2252d9595e76574d3e36af19fa';
  const workflowsManifest = `images:\n  - { name: sulla-workflows, source: ghcr.io/merchantprotocol/sulla-workflows:sha-${ oldWorkflowsPin } }\n`;
  const workflowsPaths = `on:\n  push:\n    paths:\n      - 'services/sulla-workflows/**'\n      - 'pkg/sulla-desktop/agent/workflow/**'\n      - 'pkg/sulla-desktop/runtime/containerRuntime.ts'\n      - 'pkg/sulla-desktop/pages/editor/workflow/types.ts'\n      - 'contracts/server-split/**'\n      - 'scripts/contracts/write-base-image-metadata.mjs'\n      - '.github/workflows/sulla-workflows-image.yml'\n`;
  const workflowsRepo = new FakeRepository({
    head: headSha,
    lastInput: workflowsInputCommit,
    changes: [{ sha: workflowsInputCommit, subject: 'scheduled workflows service changes (#3816)' }],
    ancestors: [[oldWorkflowsPin, headSha]],
  });
  const workflowsRegistry = new FakeRegistry({ published: [`merchantprotocol/sulla-workflows:sha-${ oldWorkflowsPin }`] });
  const { guard, output } = makeGuard({ repository: workflowsRepo, registry: workflowsRegistry, manifestText: workflowsManifest, workflowText: workflowsPaths });
  const result = await guard.verify({ checkRegistry: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.results[0].status, 'STALE-UNBUILT');
  assert.ok(output.some(line => line.includes(workflowsInputCommit.slice(0, 12))));
  assert.ok(output.some(line => line.includes('dispatch sulla-workflows-image.yml')));
});

test('GHCR tag listing follows the registry pagination link', async() => { // risk: missing a published replacement because a repository has many tags
  const calls = [];
  const response = (status, body, link = '') => ({
    ok: status >= 200 && status < 300,
    status,
    json: async() => body,
    headers: { get: name => name.toLowerCase() === 'link' ? link : null },
  });
  const fetchImpl = async(url) => {
    calls.push(url);
    if (url.includes('/token?')) return response(200, { token: 'anon-token' });
    if (url.endsWith('n=1000')) return response(200, { tags: ['sha-first'] }, '</v2/merchantprotocol/sulla-example/tags/list?n=1000&last=sha-first>; rel="next"');
    return response(200, { tags: ['sha-second'] });
  };
  const tags = await new GhcrManifestRegistry(fetchImpl).listTags(repositoryName);
  assert.deepEqual(tags, ['sha-first', 'sha-second']);
  assert.equal(calls.length, 3);
  assert.ok(calls[1].includes('/v2/merchantprotocol/sulla-example/tags/list?n=1000'));
  assert.ok(calls[2].includes('last=sha-first'));
});
