// SPDX-License-Identifier: GPL-2.0-or-later
// S1 Fresh install: files land at Dashboards/morning-report/, data.json is excluded,
// journal.json is the clean starter, reinstall/update keeps the user's journal (seedOnly),
// uninstall without removeData keeps it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { FreshInstallFixture } from './lib/FreshInstallFixture.mjs';
import { PackageLayout } from './lib/PackageLayout.mjs';
import { PackagePaths } from './lib/PackagePaths.mjs';

const layout = new PackageLayout();
const TARGET = PackagePaths.APP_TARGET;

describe('S1 fresh install', () => {
  let fx;
  let installed;

  before(async () => {
    fx = await FreshInstallFixture.create({ layout });
    installed = fx.installApp();
  });
  after(() => fx.dispose());

  // risk: irreversible side effect — wrong install semantics would clobber a user's journal
  it('package.yaml declares the app files item with journal.json seedOnly and data.json excluded', () => {
    assert.ok(fs.existsSync(layout.manifestPath()), `missing ${ layout.manifestPath() }`);
    const item = layout.appFilesItem();

    assert.ok(item, 'package.yaml has no files item');
    assert.equal(fx.targetPathOf(item), TARGET);
    assert.ok((item.seedOnly ?? []).includes('journal.json'), `seedOnly must include journal.json, got ${ JSON.stringify(item.seedOnly) }`);
    assert.ok((item.exclude ?? []).some(p => p === 'data.json' || p === '/data.json'), `exclude must include data.json, got ${ JSON.stringify(item.exclude) }`);
  });

  it('installs into a brand-new temp Files root (never the live root)', () => {
    assert.ok(!fx.filesRoot.startsWith('/mnt/sulla-files'));
    assert.equal(installed.prepared.targetPath, TARGET);
    for (const f of ['_sulla-app.yaml', 'index.html', 'checkin-funnel.html', 'journal.json']) {
      assert.ok(fs.existsSync(path.join(fx.filesRoot, TARGET, f)), `${ f } not installed at ${ TARGET }/`);
    }
    const kinds = new Set(installed.result.actions.map(a => a.kind));

    assert.deepEqual([...kinds].sort(), ['create', 'create_seedOnly']);
  });

  // risk: data accuracy / privacy — a publisher's data.json must never ship
  it('excludes data.json even when one sits in the source folder', async () => {
    const src = fx.cloneAppSource();

    try {
      fs.writeFileSync(path.join(src, 'data.json'), JSON.stringify({ schemaVersion: 1, planted: true }));
      const prepared = fx.prepareFrom(src);

      assert.ok(prepared.ok, prepared.errors?.join('\n'));
      assert.ok(!prepared.files.some(f => f.relativePath === 'data.json'), 'data.json leaked into the bundle');
      assert.ok(prepared.excluded.includes('data.json'), `expected data.json in excluded list, got ${ JSON.stringify(prepared.excluded) }`);
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
    assert.ok(!fs.existsSync(path.join(fx.filesRoot, TARGET, 'data.json')));
  });

  it('journal.json is the clean starter (byte-identical, no personal state)', () => {
    const installedText = fs.readFileSync(path.join(fx.filesRoot, TARGET, 'journal.json'), 'utf8');
    const sourceText = fs.readFileSync(path.join(layout.appDir(), 'journal.json'), 'utf8');

    assert.equal(installedText, sourceText);
    const j = JSON.parse(installedText);

    assert.equal(j.schemaVersion, 1);
    assert.deepEqual(j.goals, { twelveWeek: [], weekly: [], daily: [] });
    assert.deepEqual(j.history, []);
    assert.deepEqual(j.excuses, []);
    assert.deepEqual(j.drafts, { morning: null, evening: null });
    assert.equal(j.streak.current, 0);
    assert.equal(j.streak.best, 0);
    assert.equal(j.today.morningCompletedAt, null);
    assert.equal(j.today.eveningCompletedAt, null);
    assert.equal(j.settings?.displayName ?? '', '', 'starter must not carry a display name');
    assert.equal(j.today.pinnedWhy, '');
    assert.equal(j.tomorrowPlan.firstMove, null);
  });

  // risk: irreversible side effect — update must never overwrite the user's journal
  it('reinstall/update with a modified starter journal keeps the user journal untouched; pages update', async () => {
    const appDir = path.join(fx.filesRoot, TARGET);
    const userJournal = JSON.stringify({ schemaVersion: 1, user: 'edited-by-user', goals: { twelveWeek: [{ id: 'g1', title: 'User goal' }], weekly: [], daily: [] } });

    fs.writeFileSync(path.join(appDir, 'journal.json'), userJournal);
    const src = fx.cloneAppSource();

    try {
      const starter = JSON.parse(fs.readFileSync(path.join(src, 'journal.json'), 'utf8'));

      starter.sprint.label = 'Publisher v2 label';
      fs.writeFileSync(path.join(src, 'journal.json'), JSON.stringify(starter, null, 2));
      fs.appendFileSync(path.join(src, 'index.html'), '\n<!-- v2 -->\n');
      const prepared = fx.prepareFrom(src);

      assert.ok(prepared.ok, prepared.errors?.join('\n'));
      const { actions } = fx.simulator.install(prepared);

      assert.deepEqual(actions.find(a => a.path === 'journal.json'), { kind: 'skip_seedOnly', path: 'journal.json' });
      assert.equal(fs.readFileSync(path.join(appDir, 'journal.json'), 'utf8'), userJournal);
      assert.match(fs.readFileSync(path.join(appDir, 'index.html'), 'utf8'), /<!-- v2 -->/);

      // overwrite:true must still never clobber a seedOnly file
      fx.simulator.install(prepared, { overwrite: true });
      assert.equal(fs.readFileSync(path.join(appDir, 'journal.json'), 'utf8'), userJournal);
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
  });

  it('uninstall without removeData keeps journal.json and the collector data.json; removes pages', () => {
    const appDir = path.join(fx.filesRoot, TARGET);

    fs.writeFileSync(path.join(appDir, 'data.json'), '{"schemaVersion":1}');
    const out = fx.simulator.uninstall(TARGET, { removeData: false });

    assert.ok(out.preserved.includes('journal.json'));
    assert.ok(fs.existsSync(path.join(appDir, 'journal.json')));
    assert.ok(fs.existsSync(path.join(appDir, 'data.json')), 'untracked user data.json must survive uninstall');
    assert.ok(!fs.existsSync(path.join(appDir, 'index.html')));
    assert.ok(!fs.existsSync(path.join(appDir, 'checkin-funnel.html')));
  });

  it('fresh reinstall after uninstall keeps the surviving journal; uninstall with removeData removes it', () => {
    const appDir = path.join(fx.filesRoot, TARGET);
    const survivor = fs.readFileSync(path.join(appDir, 'journal.json'), 'utf8');

    fx.installApp();
    assert.equal(fs.readFileSync(path.join(appDir, 'journal.json'), 'utf8'), survivor);
    fx.simulator.uninstall(TARGET, { removeData: true });
    assert.ok(!fs.existsSync(path.join(appDir, 'journal.json')));
  });

  it('every agent/workflow item in package.yaml ships its folder in the package', () => {
    const items = layout.items();
    const agents = items.filter(i => i.kind === 'agent');
    const workflows = items.filter(i => ['workflow', 'routine'].includes(i.kind));

    assert.ok(agents.some(a => a.slug === PackagePaths.AGENT_SLUG), `package.yaml must include agent ${ PackagePaths.AGENT_SLUG }`);
    assert.ok(workflows.some(w => w.slug === PackagePaths.WORKFLOW_SLUG), `package.yaml must include workflow ${ PackagePaths.WORKFLOW_SLUG }`);
    for (const a of agents) assert.ok(fs.existsSync(path.join(layout.agentDir(a.slug), 'config.yaml')), `agents/${ a.slug }/config.yaml missing`);
    for (const w of workflows) assert.ok(fs.existsSync(path.join(layout.workflowDir(w.slug), 'workflow.yaml')), `workflows/${ w.slug }/workflow.yaml missing`);
  });
});
