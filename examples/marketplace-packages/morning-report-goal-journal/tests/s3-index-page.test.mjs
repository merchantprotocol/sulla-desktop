// SPDX-License-Identifier: GPL-2.0-or-later
// S3 index.html in JSDOM with a mocked bridge on a fresh install: empty state with NO
// data.json, real render with the data.json the collector produces from an empty root,
// Goal Progress from the starter journal, zero console errors / uncaught exceptions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, before, after, describe, it } from 'node:test';

import { BrowserTimezone } from './lib/BrowserTimezone.mjs';
import { CollectorRunner } from './lib/CollectorRunner.mjs';
import { FreshInstallFixture } from './lib/FreshInstallFixture.mjs';
import { JournalTimezoneSeedAudit } from './lib/JournalTimezoneSeedAudit.mjs';
import { MockSullaAppBridge } from './lib/MockSullaAppBridge.mjs';
import { PackageLayout } from './lib/PackageLayout.mjs';
import { PageHarness } from './lib/PageHarness.mjs';
import { PackagePaths } from './lib/PackagePaths.mjs';

const layout = new PackageLayout();
const TARGET = PackagePaths.APP_TARGET;
const BROWSER_ZONE = 'America/New_York';

describe('S3 index.html on a fresh install', () => {
  let fx;
  let appDir;
  let manifest;
  let harness;
  let starterJournal;
  const zone = new BrowserTimezone(BROWSER_ZONE);

  before(async () => {
    const { FilesAppManifestParser } = await import('@pkg/main/filesApp/FilesAppManifestParser');

    fx = await FreshInstallFixture.create({ layout });
    appDir = fx.installApp().appDir;
    starterJournal = fs.readFileSync(path.join(appDir, 'journal.json'), 'utf8');
    manifest = new FilesAppManifestParser().parse(fs.readFileSync(path.join(appDir, '_sulla-app.yaml')), TARGET).manifest;
  });
  afterEach(() => {
    harness?.close();
    zone.restore();
  });
  after(() => fx.dispose());

  const open = async (bridgeOptions = {}) => {
    zone.apply();
    const bridge = new MockSullaAppBridge({ appDir, manifest, page: 'index.html', ...bridgeOptions });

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
    // The timezone seeder may write journal.json once (settings.timezone := browser zone), nothing else.
    const problems = new JournalTimezoneSeedAudit({ before: starterJournal }).check(bridge.writes, BROWSER_ZONE, { expectSeed: true });

    assert.deepEqual(problems, []);
    assert.deepEqual(bridge.protocolErrors, []);
  });

  // risk: data accuracy — a zone the user already chose must never be rewritten on open
  it('opening writes nothing when settings.timezone is already set', async () => {
    const journalFile = path.join(appDir, 'journal.json');
    const journal = JSON.parse(starterJournal);

    journal.settings.timezone = 'Asia/Tokyo';
    const seeded = JSON.stringify(journal, null, 2);

    fs.writeFileSync(journalFile, seeded);
    try {
      const { h, bridge } = await open();

      await h.settle(800);
      assert.deepEqual(h.errors, []);
      assert.deepEqual(new JournalTimezoneSeedAudit({ before: journal }).check(bridge.writes, BROWSER_ZONE, { expectSeed: false }), []);
      assert.equal(fs.readFileSync(journalFile, 'utf8'), seeded, 'journal.json changed on disk');
    } finally {
      fs.writeFileSync(journalFile, starterJournal);
    }
  });

  // risk: permissions — a read-only (pre-grant) bridge must never be written through
  it('opening writes nothing when the bridge is read-only', async () => {
    const { h, bridge } = await open({ readOnly: true });

    await h.settle(800);
    assert.equal(typeof h.window.sullaApp.files.write, 'undefined', 'harness read-only bridge still exposes write');
    assert.deepEqual(bridge.writes, []);
    assert.equal(fs.readFileSync(path.join(appDir, 'journal.json'), 'utf8'), starterJournal, 'journal.json changed on disk');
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
