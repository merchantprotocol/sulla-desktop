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
import { PageClock } from './lib/PageClock.mjs';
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
  const aucklandZone = new BrowserTimezone('Pacific/Auckland');
  const laZone = new BrowserTimezone('America/Los_Angeles');
  const extraZones = [aucklandZone, laZone];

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
    for (const z of extraZones) z.restore();
  });
  after(() => fx?.dispose());

  const journalPath = () => path.join(appDir, PackagePaths.JOURNAL);
  const readJournal = () => JSON.parse(fs.readFileSync(journalPath(), 'utf8'));
  const seedJournal = (settings, topLevel = {}) => {
    const journal = { ...JSON.parse(starterJournal), ...topLevel };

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
  const openPage = async ({ page = 'index.html', browserZone = zone, clock = null } = {}) => {
    browserZone.apply();
    const bridge = new MockSullaAppBridge({ appDir, manifest, page });

    harness = await new PageHarness({ appDir, page, bridge, clock }).open();
    await harness.settle(600);

    return { h: harness, bridge };
  };
  const openIndex = () => openPage();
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

  // risk: data accuracy — a valid legacy top-level journal.timezone already decides the zone;
  // seeding the browser zone over it would silently move the user's day to another zone
  it('index.html: valid legacy journal.timezone with empty settings.timezone makes zero journal writes and renders in Berlin', async () => {
    const seeded = seedJournal({ timezone: '' }, { timezone: 'Europe/Berlin' });
    const onDisk = fs.readFileSync(journalPath(), 'utf8');

    seedSystemUtcData();
    const { h, bridge } = await openIndex();

    await h.settle(1200);
    assert.deepEqual(h.errors, []);
    assert.deepEqual(bridge.protocolErrors, []);
    assert.ok(bridge.reads.includes(PackagePaths.JOURNAL), 'index.html never read journal.json, so the no-write result proves nothing');
    assert.deepEqual(new JournalTimezoneSeedAudit({ before: seeded }).check(bridge.writes, BROWSER_ZONE, { expectSeed: false }), [],
      `writes: ${ JSON.stringify(journalWrites(bridge).map(j => ({ timezone: j?.timezone, settingsTimezone: j?.settings?.timezone }))) }`);
    assert.equal(fs.readFileSync(journalPath(), 'utf8'), onDisk, 'journal.json changed on disk');
    // Renders in Berlin, not the stubbed New York browser zone and not the collector's UTC.
    const berlinStart = zone.formatTime(EVENT_START, 'Europe/Berlin');
    const schedule = h.text('#mr-body-schedule');

    assert.ok(schedule.includes(berlinStart), `schedule should show ${ berlinStart } (Europe/Berlin); got: ${ schedule.slice(0, 300) }`);
    assert.ok(!schedule.includes(zone.formatTime(EVENT_START)), `schedule shows the browser-zone time: ${ schedule.slice(0, 300) }`);
    const now = Date.now();
    const tzLabel = h.text('#mr-tz-label');

    assert.ok(tzLabel.startsWith(zone.shortName(now, 'Europe/Berlin')), `tz label should be ${ zone.shortName(now, 'Europe/Berlin') }, got "${ tzLabel }"`);
  });

  // risk: data accuracy — same legacy-zone rule on the funnel. The funnel rolls journal.today over
  // to the local date on open, so the clock is pinned where Berlin is already Dec 29 but New York
  // is still Dec 28 and today.date is Berlin's: zero writes means no seed AND "today" is Berlin's.
  it('checkin-funnel.html: valid legacy journal.timezone with empty settings.timezone makes zero journal writes and uses the Berlin day', async () => {
    const nowMs = Date.parse('2026-12-28T23:30:00Z'); // Berlin Dec 29 00:30, New York Dec 28 18:30
    const starter = JSON.parse(starterJournal);
    const seeded = seedJournal({ timezone: '' }, { timezone: 'Europe/Berlin', today: { ...starter.today, date: '2026-12-29' } });
    const onDisk = fs.readFileSync(journalPath(), 'utf8');

    assert.notEqual(zone.formatDateHeader(nowMs), zone.formatDateHeader(nowMs, 'Europe/Berlin'), 'pinned instant must split the two zones across dates');
    const { h, bridge } = await openPage({ page: 'checkin-funnel.html', clock: new PageClock(nowMs) });

    await h.settle(1200);
    assert.deepEqual(h.errors, []);
    assert.deepEqual(bridge.protocolErrors, []);
    assert.ok(bridge.reads.includes(PackagePaths.JOURNAL), 'checkin-funnel.html never read journal.json, so the no-write result proves nothing');
    assert.deepEqual(new JournalTimezoneSeedAudit({ before: seeded }).check(bridge.writes, BROWSER_ZONE, { expectSeed: false }), [],
      `writes: ${ JSON.stringify(journalWrites(bridge).map(j => ({ timezone: j?.timezone, settingsTimezone: j?.settings?.timezone, todayDate: j?.today?.date }))) }`);
    assert.equal(fs.readFileSync(journalPath(), 'utf8'), onDisk, 'journal.json changed on disk');
  });

  // risk: data accuracy — an unusable legacy zone must not block the one-time seed, and the seed
  // must touch nothing but settings.timezone (the legacy field stays as the user left it).
  // Clock pinned and today.date preset to that New York day so the funnel's day rollover adds no write.
  for (const page of ['index.html', 'checkin-funnel.html']) {
    it(`${ page }: invalid legacy journal.timezone still seeds exactly once, changing only settings.timezone`, async () => {
      const nowMs = Date.parse('2026-12-28T17:00:00Z'); // New York Dec 28 12:00
      const starter = JSON.parse(starterJournal);
      const seeded = seedJournal({ timezone: '', displayName: 'Test Person' }, { timezone: 'Not/AZone', today: { ...starter.today, date: '2026-12-28' } });

      seedSystemUtcData();
      const { h, bridge } = await openPage({ page, clock: new PageClock(nowMs) });

      await h.waitFor(() => journalWrites(bridge).length > 0, { label: 'journal.json seed write' })
        .catch(() => assert.fail(`no journal.json seed write with legacy timezone 'Not/AZone' (writes: ${ JSON.stringify(bridge.writes.map(w => w.path)) })`));
      await h.settle(800);
      assert.deepEqual(h.errors, []);
      assert.equal(journalWrites(bridge).length, 1, 'expected exactly one journal write');
      assert.deepEqual(new JournalTimezoneSeedAudit({ before: seeded }).check(bridge.writes, BROWSER_ZONE, { expectSeed: true }), []);
      const saved = readJournal();

      assert.equal(saved.settings.timezone, BROWSER_ZONE);
      assert.equal(saved.timezone, 'Not/AZone', 'the legacy top-level timezone was rewritten');
    });
  }

  /** data.json with the given all-day events, generated just before the pinned page clock. */
  const seedAllDayData = (nowMs, events) => {
    const res = runner.run();

    assert.equal(res.status, 0, `collector failed:\n${ res.stderr.slice(-1200) }`);
    const data = runner.readDataJson();

    data.timezone = 'UTC';
    data.timezoneSource = 'system';
    if ('generatedAt' in data) data.generatedAt = new Date(nowMs - 30 * 60 * 1000).toISOString();
    data.schedule = events.map(([id, title, startAt, endAt]) => ({ id, title, allDay: true, startAt, endAt, location: '', attendees: '', notes: '' }));
    fs.writeFileSync(runner.dataJsonPath(), JSON.stringify(data, null, 2));
  };

  // risk: data accuracy — east of UTC+12 a local midnight is the previous UTC day; reading it at
  // UTC+12h put Auckland all-day events on the wrong date (today's hidden, yesterday's shown)
  it('index.html in Pacific/Auckland shows today\'s +13:00 all-day event and hides yesterday\'s', async () => {
    const nowMs = Date.parse('2026-12-28T12:00:00+13:00');

    seedJournal({ timezone: '' });
    seedAllDayData(nowMs, [
      ['evt-akl-28', 'Auckland Dec 28 offsite', '2026-12-28T00:00:00+13:00', '2026-12-29T00:00:00+13:00'],
      ['evt-akl-27', 'Auckland Dec 27 holiday', '2026-12-27T00:00:00+13:00', '2026-12-28T00:00:00+13:00'],
    ]);
    const { h } = await openPage({ browserZone: aucklandZone, clock: new PageClock(nowMs) });

    assert.deepEqual(h.errors, []);
    assert.equal(h.text('#mr-date-line'), aucklandZone.formatDateHeader(nowMs), 'page clock is not on Dec 28 Auckland');
    const schedule = h.text('#mr-body-schedule');

    assert.ok(schedule.includes('Auckland Dec 28 offsite'), `today's Auckland all-day event is missing: ${ schedule.slice(0, 300) }`);
    assert.ok(!schedule.includes('Auckland Dec 27 holiday'), `yesterday's Auckland all-day event is shown: ${ schedule.slice(0, 300) }`);
  });

  // risk: data accuracy — a UTC-midnight all-day event (how Google exports dates) is a date, not
  // an instant; west of UTC it must not slide to the previous local day
  it('index.html in America/Los_Angeles shows a UTC-midnight all-day event on its UTC date only', async () => {
    seedJournal({ timezone: '' });
    const events = [
      ['evt-utc-28', 'UTC Dec 28 all-day', '2026-12-28T00:00:00Z', '2026-12-29T00:00:00Z'],
      ['evt-utc-27', 'UTC Dec 27 all-day', '2026-12-27T00:00:00Z', '2026-12-28T00:00:00Z'],
    ];
    const visibleOn = async (localNoonIso) => {
      const nowMs = Date.parse(localNoonIso);

      seedAllDayData(nowMs, events);
      const { h } = await openPage({ browserZone: laZone, clock: new PageClock(nowMs) });

      assert.deepEqual(h.errors, []);
      assert.equal(h.text('#mr-date-line'), laZone.formatDateHeader(nowMs));
      const schedule = h.text('#mr-body-schedule');

      h.close();
      harness = null;

      return events.filter(([, title]) => schedule.includes(title)).map(([id]) => id);
    };

    assert.deepEqual(await visibleOn('2026-12-27T12:00:00-08:00'), ['evt-utc-27'], 'Dec 27 LA');
    assert.deepEqual(await visibleOn('2026-12-28T12:00:00-08:00'), ['evt-utc-28'], 'Dec 28 LA');
    assert.deepEqual(await visibleOn('2026-12-29T12:00:00-08:00'), [], 'Dec 29 LA');
  });
});
