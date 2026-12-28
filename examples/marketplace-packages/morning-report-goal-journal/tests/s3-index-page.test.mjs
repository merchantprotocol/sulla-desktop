// SPDX-License-Identifier: GPL-2.0-or-later
// S3 index.html in JSDOM with a mocked bridge on a fresh install: empty state with NO
// data.json, real render with the data.json the collector produces from an empty root,
// Goal Progress from the starter journal, zero console errors / uncaught exceptions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, before, after, describe, it } from 'node:test';

import { CollectorRunner } from './lib/CollectorRunner.mjs';
import { FreshInstallFixture } from './lib/FreshInstallFixture.mjs';
import { MockSullaAppBridge } from './lib/MockSullaAppBridge.mjs';
import { PackageLayout } from './lib/PackageLayout.mjs';
import { PageHarness } from './lib/PageHarness.mjs';
import { PackagePaths } from './lib/PackagePaths.mjs';

const layout = new PackageLayout();
const TARGET = PackagePaths.APP_TARGET;

describe('S3 index.html on a fresh install', () => {
  let fx;
  let appDir;
  let manifest;
  let harness;

  before(async () => {
    const { FilesAppManifestParser } = await import('@pkg/main/filesApp/FilesAppManifestParser');

    fx = await FreshInstallFixture.create({ layout });
    appDir = fx.installApp().appDir;
    manifest = new FilesAppManifestParser().parse(fs.readFileSync(path.join(appDir, '_sulla-app.yaml')), TARGET).manifest;
  });
  afterEach(() => harness?.close());
  after(() => fx.dispose());

  const open = async () => {
    const bridge = new MockSullaAppBridge({ appDir, manifest, page: 'index.html' });

    harness = await new PageHarness({ appDir, page: 'index.html', bridge }).open();
    await harness.settle(600);

    return { h: harness, bridge };
  };
  const shown = (h, id) => {
    const el = h.$(`#${ id }`);

    return Boolean(el && !el.hidden && el.classList.contains('mr-visible'));
  };

  it('renders the empty state with NO data.json and no errors', async () => {
    assert.ok(!fs.existsSync(path.join(appDir, 'data.json')));
    const { h, bridge } = await open();

    assert.deepEqual(h.errors, []);
    assert.ok(bridge.reads.includes('data.json') && bridge.reads.includes('journal.json'));
    assert.ok(shown(h, 'mr-banner'), 'missing-data banner not shown');
    assert.match(h.text('#mr-banner-title'), /no report yet/i);
    assert.doesNotMatch(h.text('#mr-banner'), /invalid|malformed|could not parse/i);
    assert.ok(!shown(h, 'mr-bridge-banner'), 'granted bridge still shows the read-only preview banner');
    // Opening may only adopt the browser timezone into an empty journal settings.timezone (S7); nothing else.
    const starter = JSON.parse(fs.readFileSync(path.join(layout.appDir(), 'journal.json'), 'utf8'));

    for (const w of bridge.writes) {
      assert.equal(w.path, 'journal.json', `opening the dashboard wrote ${ w.path }`);
      const j = JSON.parse(w.content);

      assert.ok(typeof j.settings?.timezone === 'string' && j.settings.timezone.length > 0, 'opening wrote journal.json without adopting a timezone');
      assert.deepEqual(j.goals, starter.goals, 'opening the dashboard changed goals');
      assert.equal(j.settings.displayName, starter.settings.displayName, 'opening the dashboard changed displayName');
    }
    assert.deepEqual(bridge.protocolErrors, []);
  });

  it('Goal Progress renders from the starter journal (empty goals, zero streak, add CTA)', async () => {
    const { h } = await open();

    assert.deepEqual(h.errors, []);
    assert.match(h.text('#mr-title-goals'), /Goal Progress/);
    assert.match(h.text('#mr-gp-goals'), /no 12-week goals yet/i);
    assert.equal(h.text('#mr-gp-streak'), '0');
    assert.ok(h.$('#mr-gp-add-goal'), 'Add 12-Week Goal control missing');
    assert.doesNotMatch(h.text('#mr-sec-goals'), /NaN|undefined|null/);
  });

  // risk: data accuracy — collector output for a brand-new user must render, not error
  it('renders with the data.json the collector produces from an empty temp root', async () => {
    const collector = layout.findCollector();

    assert.ok(collector, 'generate_morning_report.py not shipped in the package');
    const run = new CollectorRunner({ collectorPath: collector, filesRoot: fx.filesRoot }).run();

    assert.equal(run.status, 0, `collector failed:\n${ run.stderr.slice(-1200) }`);
    assert.ok(fs.existsSync(path.join(appDir, 'data.json')));
    const { h } = await open();

    assert.deepEqual(h.errors, []);
    assert.ok(!(shown(h, 'mr-banner') && /invalid|malformed|could not parse|schema/i.test(h.text('#mr-banner'))), `data banner: ${ h.text('#mr-banner') }`);
    assert.doesNotMatch(h.text('#mr-freshness-text'), /waiting for first report/i);
    for (const id of ['mr-body-schedule', 'mr-body-decide', 'mr-body-projects', 'mr-body-routines']) {
      assert.ok(h.text(`#${ id }`).length > 0, `${ id } rendered nothing`);
      assert.doesNotMatch(h.text(`#${ id }`), /NaN|undefined/);
    }
  });
});
