// SPDX-License-Identifier: GPL-2.0-or-later
// S7 Timezone on a fresh install. The VM collector often runs in UTC and reports
// {timezone:'UTC', timezoneSource:'system'}; the dashboard must then follow the user's
// browser zone, adopt it into journal.json settings.timezone once (never overwriting a
// chosen zone), and the collector must record where its timezone came from.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';

import { BrowserTimezone } from './lib/BrowserTimezone.mjs';
import { CollectorRunner } from './lib/CollectorRunner.mjs';
import { FreshInstallFixture } from './lib/FreshInstallFixture.mjs';
import { JournalTimezoneSeedAudit } from './lib/JournalTimezoneSeedAudit.mjs';
import { MockSullaAppBridge } from './lib/MockSullaAppBridge.mjs';
import { PackageLayout } from './lib/PackageLayout.mjs';
import { PackagePaths } from './lib/PackagePaths.mjs';
import { PageHarness } from './lib/PageHarness.mjs';

const layout = new PackageLayout();
const BROWSER_ZONE = 'America/New_York';
const EVENT_START = Date.parse('2026-12-28T14:00:00Z'); // 9:00 AM EST, 2:00 PM UTC
const EVENT_END = Date.parse('2026-12-28T15:00:00Z');

describe('S7 timezone follows the browser on a fresh install', () => {
  let fx;
  let appDir;
  let manifest;
  let runner;
  let starterJournal;
  let harness;
  const zone = new BrowserTimezone(BROWSER_ZONE);

  before(async () => {
    const { FilesAppManifestParser } = await import('@pkg/main/filesApp/FilesAppManifestParser');

    fx = await FreshInstallFixture.create({ layout });
    appDir = fx.installApp().appDir;
    manifest = new FilesAppManifestParser().parse(fs.readFileSync(path.join(appDir, '_sulla-app.yaml')), PackagePaths.APP_TARGET).manifest;
    starterJournal = fs.readFileSync(path.join(appDir, PackagePaths.JOURNAL), 'utf8');
    const collector = layout.findCollector();

    assert.ok(collector, `${ PackagePaths.COLLECTOR_BASENAME } not shipped in the package`);
    runner = new CollectorRunner({ collectorPath: collector, filesRoot: fx.filesRoot });
  });
  afterEach(() => {
    harness?.close();
    harness = null;
    zone.restore();
  });
  after(() => fx?.dispose());

  const journalPath = () => path.join(appDir, PackagePaths.JOURNAL);
  const readJournal = () => JSON.parse(fs.readFileSync(journalPath(), 'utf8'));
  const seedJournal = (settings) => {
    const journal = JSON.parse(starterJournal);

    journal.settings = { ...journal.settings, ...settings };
    fs.writeFileSync(journalPath(), JSON.stringify(journal, null, 2));

    return journal;
  };
  /** data.json exactly as a UTC VM collector writes it, plus one timed event. */
  const seedSystemUtcData = () => {
    const res = runner.run();

    assert.equal(res.status, 0, `collector failed:\n${ res.stderr.slice(-1200) }`);
    const data = runner.readDataJson();

    data.timezone = 'UTC';
    data.timezoneSource = 'system';
    data.schedule = [{ id: 'evt-tz', title: 'Timezone probe', allDay: false, startAt: new Date(EVENT_START).toISOString(), endAt: new Date(EVENT_END).toISOString(), location: '', attendees: '', notes: '' }];
    fs.writeFileSync(runner.dataJsonPath(), JSON.stringify(data, null, 2));
  };
  const openIndex = async () => {
    zone.apply();
    const bridge = new MockSullaAppBridge({ appDir, manifest, page: 'index.html' });

    harness = await new PageHarness({ appDir, page: 'index.html', bridge }).open();
    await harness.settle(600);

    return { h: harness, bridge };
  };
  const journalWrites = bridge => bridge.writes.filter(w => w.path === PackagePaths.JOURNAL).map(w => JSON.parse(w.content));

  // risk: data accuracy — a UTC VM must not shift the user's calendar by hours
  it('index.html renders schedule times, tz label and date in the browser zone, not the collector UTC', async () => {
    seedJournal({ timezone: '' });
    seedSystemUtcData();
    const { h } = await openIndex();
    const nyStart = zone.formatTime(EVENT_START);
    const utcStart = zone.formatTime(EVENT_START, 'UTC');

    assert.notEqual(nyStart, utcStart);
    assert.deepEqual(h.errors, []);
    const schedule = h.text('#mr-body-schedule');

    assert.ok(schedule.includes(nyStart), `schedule should show ${ nyStart } (${ BROWSER_ZONE }); got: ${ schedule.slice(0, 300) }`);
    assert.ok(!schedule.includes(utcStart), `schedule shows the UTC time ${ utcStart }: ${ schedule.slice(0, 300) }`);
    const now = Date.now();
    const tzLabel = h.text('#mr-tz-label');

    assert.ok(tzLabel.startsWith(zone.shortName(now)), `tz label should be ${ zone.shortName(now) }, got "${ tzLabel }"`);
    assert.ok([zone.formatDateHeader(now - 5000), zone.formatDateHeader(now)].includes(h.text('#mr-date-line')), `date line "${ h.text('#mr-date-line') }" is not today in ${ BROWSER_ZONE }`);
  });

  // risk: data accuracy — first load adopts the browser zone so the collector stops guessing
  it('first load with empty settings.timezone writes the browser zone through the bridge and keeps other settings', async () => {
    const seeded = seedJournal({ timezone: '', displayName: 'Test Person', weekStartsOn: 'monday' });
    seedSystemUtcData();
    const { h, bridge } = await openIndex();

    await h.waitFor(() => journalWrites(bridge).some(j => j?.settings?.timezone === BROWSER_ZONE), { label: `journal.json write with settings.timezone=${ BROWSER_ZONE }` })
      .catch(() => assert.fail(`no journal.json write set settings.timezone=${ BROWSER_ZONE } (writes: ${ JSON.stringify(bridge.writes.map(w => w.path)) })`));
    assert.deepEqual(h.errors, []);
    assert.deepEqual(bridge.protocolErrors, []);
    assert.deepEqual(new JournalTimezoneSeedAudit({ before: seeded }).check(bridge.writes, BROWSER_ZONE, { expectSeed: true }), []);
    const saved = readJournal();

    assert.equal(saved.settings.timezone, BROWSER_ZONE);
    assert.equal(saved.settings.displayName, 'Test Person', 'displayName lost when timezone was adopted');
    assert.equal(saved.settings.weekStartsOn, 'monday', 'unknown settings key dropped when timezone was adopted');
    assert.deepEqual(saved.goals, JSON.parse(starterJournal).goals, 'goals changed by the timezone adoption');
  });

  // risk: data accuracy — a zone the user chose must survive every page load
  it('an existing settings.timezone is never overwritten by the browser zone', async () => {
    seedJournal({ timezone: 'Asia/Tokyo', displayName: 'Test Person' });
    seedSystemUtcData();
    const { h, bridge } = await openIndex();

    await h.settle(800);
    assert.deepEqual(h.errors, []);
    for (const j of journalWrites(bridge)) assert.equal(j?.settings?.timezone, 'Asia/Tokyo', 'a journal write replaced the user-chosen timezone');
    assert.equal(readJournal().settings.timezone, 'Asia/Tokyo');
    assert.equal(readJournal().settings.displayName, 'Test Person');
  });

  // risk: data accuracy — the page needs to know whether data.json's zone is a real choice or a VM default
  it('collector writes top-level timezoneSource into data.json and reports journal when settings.timezone is set', () => {
    seedJournal({ timezone: '' });
    let res = runner.run();

    assert.equal(res.status, 0, res.stderr.slice(-1200));
    let data = runner.readDataJson();

    assert.ok(typeof data.timezoneSource === 'string' && data.timezoneSource.length > 0, `data.json lacks top-level timezoneSource (keys: ${ Object.keys(data).join(', ') })`);
    assert.doesNotMatch(data.timezoneSource, /^journal/, 'empty journal timezone must not be reported as a journal source');

    seedJournal({ timezone: BROWSER_ZONE });
    res = runner.run();
    assert.equal(res.status, 0, res.stderr.slice(-1200));
    data = runner.readDataJson();
    assert.equal(data.timezone, BROWSER_ZONE);
    // Spec says "journal"; the pre-fix stdout label was "journal.settings.timezone". Either names the journal.
    assert.match(String(data.timezoneSource), /^journal(\.settings\.timezone)?$/, `timezoneSource should name the journal, got ${ data.timezoneSource }`);
    const schema = runner.validateWithCollectorSchema();

    assert.ok(schema.ok, schema.output);
  });
});
