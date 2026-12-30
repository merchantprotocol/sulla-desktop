// SPDX-License-Identifier: GPL-2.0-or-later
// S2 Manifest: _sulla-app.yaml passes the REAL FilesAppManifestParser; package.yaml items
// match what the publish tool accepts; agent config + workflow yaml parse and line up.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';

import YAML from 'yaml';

import { BundlePreparer } from './lib/BundlePreparer.mjs';
import { PackageItemRules } from './lib/PackageItemRules.mjs';
import { PackageLayout } from './lib/PackageLayout.mjs';
import { PackagePaths } from './lib/PackagePaths.mjs';

const layout = new PackageLayout();
const TARGET = PackagePaths.APP_TARGET;

describe('S2 manifests', () => {
  let parser;
  let rules;
  let appManifest;

  before(async () => {
    const { FilesAppManifestParser } = await import('@pkg/main/filesApp/FilesAppManifestParser');

    parser = new FilesAppManifestParser();
    rules = await PackageItemRules.create();
    const parsed = parser.parse(fs.readFileSync(path.join(layout.appDir(), '_sulla-app.yaml')), TARGET);

    assert.ok(parsed.ok, `FilesAppManifestParser rejected _sulla-app.yaml: ${ parsed.error }`);
    appManifest = parsed.manifest;
  });

  // risk: permissions — the manifest is the app's sandbox grant
  it('_sulla-app.yaml is accepted by FilesAppManifestParser with least-privilege grants', () => {
    assert.equal(appManifest.entry, 'index.html');
    assert.ok(appManifest.allowedPages.includes('checkin-funnel.html'));
    for (const page of appManifest.allowedPages) assert.ok(fs.existsSync(path.join(layout.appDir(), page)), `page ${ page } missing`);
    assert.deepEqual(appManifest.files.write, ['.json'], 'pages must only be able to write .json');
    assert.equal(appManifest.chat.enabled, true);
    assert.equal(appManifest.chat.agentId, PackagePaths.AGENT_SLUG);
    for (const key of ['morning-checkin', 'evening-autopsy']) assert.ok(appManifest.chat.allowedThreadKeys.includes(key), `thread key ${ key } not allowed`);
  });

  it('parser rule check is live (a pinned sulla-desktop agent is refused)', () => {
    const raw = fs.readFileSync(path.join(layout.appDir(), '_sulla-app.yaml'), 'utf8').replace(/agentId:\s*goal-coach/, 'agentId: sulla-desktop');

    assert.equal(parser.parse(raw, TARGET).ok, false);
  });

  it('package.yaml items match the shape the publish tool accepts', () => {
    assert.ok(fs.existsSync(layout.manifestPath()), 'package.yaml missing');
    const errors = rules.check(layout.readManifest());

    assert.deepEqual(errors, []);
  });

  it('package files placements pass validatePackageFilesPlacements', async () => {
    const { FilesBundleValidator } = await import('@pkg/main/marketplace/FilesBundleValidator');
    const v = new FilesBundleValidator();
    const placements = layout.items('files').map((item) => {
      const targetPath = String(item.targetPath ?? item.sourcePath).replace(/\/+$/, '');
      const t = v.validateTargetPath(targetPath);

      assert.ok(t.ok, t.error);

      return { slug: item.slug || t.targetSlug, targetPath: t.targetPath, bundlePrefix: `files/${ item.slug || t.targetSlug }/` };
    });

    assert.ok(placements.length >= 1);
    const res = v.validatePackageFilesPlacements(placements);

    assert.ok(res.ok, res.errors?.join('\n'));
  });

  it('goal-coach agent config parses and is bound to the Files App chat', () => {
    const dir = layout.agentDir(PackagePaths.AGENT_SLUG);
    const config = YAML.parse(fs.readFileSync(path.join(dir, 'config.yaml'), 'utf8'), { maxAliasCount: 0 });

    for (const key of ['name', 'type', 'version', 'description']) assert.ok(config[key], `config.yaml missing ${ key }`);
    assert.equal(config.enabled, true);
    assert.deepEqual(config.tools ?? [], [], 'coach must not get tools');
    assert.ok(fs.existsSync(path.join(dir, 'prompt.md')), 'prompt.md missing');
    const prompt = fs.readFileSync(path.join(dir, 'prompt.md'), 'utf8');

    for (const block of ['goal-coach-proposal', 'goal-coach-state', 'goal-coach-commit']) assert.ok(prompt.includes(block), `prompt.md lacks ${ block } contract`);
  });

  it('morning-report workflow yaml parses, is well-formed, and runs a collector shipped in the package', () => {
    const file = path.join(layout.workflowDir(PackagePaths.WORKFLOW_SLUG), 'workflow.yaml');
    const wf = YAML.parse(fs.readFileSync(file, 'utf8'), { maxAliasCount: 0 });

    assert.equal(wf.id, PackagePaths.WORKFLOW_SLUG);
    assert.ok(Array.isArray(wf.nodes) && wf.nodes.length >= 2);
    const ids = new Set(wf.nodes.map(n => n.id));

    assert.equal(ids.size, wf.nodes.length, 'duplicate node ids');
    for (const e of wf.edges ?? []) assert.ok(ids.has(e.source) && ids.has(e.target), `edge ${ e.id } references a missing node`);
    const trigger = wf.nodes.find(n => n.data?.category === 'trigger');

    assert.ok(trigger, 'no trigger node');
    const exec = wf.nodes.find(n => n.data?.config?.toolName === 'exec');
    const command = String(exec?.data?.config?.defaults?.command ?? '');

    assert.match(command, /generate_morning_report\.py/);
    assert.doesNotMatch(command, /\/Users\//);
    assert.ok(layout.findCollector(), `${ PackagePaths.COLLECTOR_BASENAME } not shipped in the package`);
  });

  // risk: irreversible side effect — the maintainer's fixture test must never ship, the workflow's script must
  it('real BundlePreparer excludes collector/test_projects_collector.py and includes collector/generate_morning_report.py', async () => {
    const item = layout.appFilesItem();
    const dir = layout.localDirForFilesItem(item);

    assert.ok(fs.existsSync(path.join(dir, PackagePaths.COLLECTOR_TEST_REL)), `source folder lacks ${ PackagePaths.COLLECTOR_TEST_REL }; the exclusion check would be vacuous`);
    const prepared = (await BundlePreparer.create()).prepare({
      bundleRoot: dir,
      targetPath: String(item.targetPath ?? item.sourcePath).replace(/\/+$/, ''),
      seedOnly:   item.seedOnly ?? [],
      exclude:    item.exclude ?? [],
    });

    assert.ok(prepared.ok, prepared.errors?.join('\n'));
    const shipped = prepared.files.map(f => f.relativePath);

    assert.ok(!shipped.includes(PackagePaths.COLLECTOR_TEST_REL), `${ PackagePaths.COLLECTOR_TEST_REL } leaked into the bundle`);
    assert.ok(prepared.excluded.includes(PackagePaths.COLLECTOR_TEST_REL), `expected ${ PackagePaths.COLLECTOR_TEST_REL } in excluded, got ${ JSON.stringify(prepared.excluded) }`);
    assert.ok(shipped.includes(PackagePaths.COLLECTOR_REL), `${ PackagePaths.COLLECTOR_REL } missing from the bundle (shipped: ${ shipped.join(', ') })`);
  });

  // risk: core business rule — on a fresh install the daily workflow must find its script
  it('workflow exec path points at a file a package files item actually installs', async () => {
    const wf = YAML.parse(fs.readFileSync(path.join(layout.workflowDir(PackagePaths.WORKFLOW_SLUG), 'workflow.yaml'), 'utf8'), { maxAliasCount: 0 });
    const command = String(wf.nodes.find(n => n.data?.config?.toolName === 'exec')?.data?.config?.defaults?.command ?? '');
    const scriptRel = PackagePaths.filesPathFromCommand(command);

    assert.ok(scriptRel, `cannot resolve a Files-root-relative script path from: ${ command }`);
    const preparer = await BundlePreparer.create();
    const installed = new Set();

    for (const item of layout.items('files')) {
      const dir = layout.localDirForFilesItem(item);
      const targetPath = String(item.targetPath ?? item.sourcePath).replace(/\/+$/, '');
      const prepared = dir ? preparer.prepare({ bundleRoot: dir, targetPath, seedOnly: item.seedOnly ?? [], exclude: item.exclude ?? [] }) : { ok: false, errors: ['no local dir'] };

      assert.ok(prepared.ok, `files item ${ targetPath }: ${ prepared.errors?.join('; ') }`);
      for (const f of prepared.files) installed.add(`${ prepared.targetPath }/${ f.relativePath }`);
    }
    assert.ok(installed.has(scriptRel), `workflow runs "${ scriptRel }" but no package files item installs it (files items install: ${ [...installed].filter(p => p.endsWith('.py')).join(', ') || 'no .py files' })`);
  });
});
