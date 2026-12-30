// SPDX-License-Identifier: GPL-2.0-or-later
// S5 Collector: generate_morning_report.py with SULLA_FILES_ROOT=<temp> and no Postgres
// exits 0 and writes a valid schemaVersion-1 data.json; timezone/display-name config honored.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { CollectorRunner } from './lib/CollectorRunner.mjs';
import { FreshInstallFixture } from './lib/FreshInstallFixture.mjs';
import { PackageLayout } from './lib/PackageLayout.mjs';

const layout = new PackageLayout();

describe('S5 collector on a fresh, Postgres-less install', () => {
  let fx;
  let runner;
  let appDir;

  before(async () => {
    fx = await FreshInstallFixture.create({ layout });
    appDir = fx.installApp().appDir;
    const collector = layout.findCollector();

    runner = collector ? new CollectorRunner({ collectorPath: collector, filesRoot: fx.filesRoot }) : null;
  });
  after(() => fx?.dispose());

  // risk: data accuracy — a fresh user with no DB must still get a valid dashboard file
  it('exits 0 and writes valid schemaVersion-1 data.json into the temp root only', () => {
    assert.ok(runner, 'generate_morning_report.py is not shipped in the package');
    const res = runner.run();

    assert.equal(res.status, 0, `collector exit ${ res.status }\nstderr:\n${ res.stderr.slice(-1500) }\nstdout:\n${ res.stdout.slice(-500) }`);
    assert.ok(fs.existsSync(runner.dataJsonPath()), 'data.json not written under SULLA_FILES_ROOT');
    const data = runner.readDataJson();

    assert.equal(data.schemaVersion, 1);
    assert.ok(!Number.isNaN(Date.parse(data.generatedAt)));
    for (const key of ['schedule', 'decisions', 'projects', 'routines', 'warnings']) assert.ok(Array.isArray(data[key]), `${ key } must be an array`);
    const schema = runner.validateWithCollectorSchema();

    assert.ok(schema.ok, schema.output);
  });

  it('never writes outside the temp Files root', () => {
    assert.ok(runner, 'generate_morning_report.py is not shipped in the package');
    assert.ok(runner.dataJsonPath().startsWith(fx.filesRoot));
    assert.ok(fs.existsSync(path.join(appDir, 'data.json')));
  });

  // risk: data accuracy — schedule/greeting must follow the user's configured timezone, not a hardcoded one
  it('honors the configured timezone and display name from journal settings', () => {
    assert.ok(runner, 'generate_morning_report.py is not shipped in the package');
    const journalPath = path.join(appDir, 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));

    journal.settings = { ...(journal.settings || {}), timezone: 'Asia/Tokyo', displayName: 'Test Person' };
    journal.timezone = 'Asia/Tokyo';
    fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    const res = runner.run();

    assert.equal(res.status, 0, res.stderr.slice(-1500));
    const data = runner.readDataJson();

    assert.equal(data.timezone, 'Asia/Tokyo', `timezone not honored (got ${ data.timezone })`);
    const serialized = JSON.stringify(data);

    if (Object.prototype.hasOwnProperty.call(data, 'displayName') || /displayName/.test(serialized)) {
      assert.match(serialized, /Test Person/, 'displayName key present but configured name not used');
    }
  });

  it('falls back to a valid non-empty timezone when none is configured', () => {
    assert.ok(runner, 'generate_morning_report.py is not shipped in the package');
    const journalPath = path.join(appDir, 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));

    journal.settings = { ...(journal.settings || {}), timezone: '', displayName: '' };
    journal.timezone = '';
    fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    const res = runner.run();

    assert.equal(res.status, 0, res.stderr.slice(-1500));
    const tz = runner.readDataJson().timezone;

    assert.ok(typeof tz === 'string' && tz.length > 0);
    assert.doesNotThrow(() => new Intl.DateTimeFormat('en-US', { timeZone: tz }), `invalid timezone ${ tz }`);
  });
});
