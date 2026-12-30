// SPDX-License-Identifier: GPL-2.0-or-later
// S6 Personal-data sweep: no author names, orgs, emails, phone numbers, /Users/ paths or
// real goal text anywhere in the package. Any hit fails.
//
// Real goal text: set MRGJ_REAL_GOALS_FILE to a local JSON file (array of strings) kept
// OUTSIDE the repo to also sweep for the author's actual goal wording. It is never
// committed or printed (hits are reported as "[redacted goal text]").
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { PackageLayout } from './lib/PackageLayout.mjs';
import { PersonalDataSweeper } from './lib/PersonalDataSweeper.mjs';

const layout = new PackageLayout();

class RealGoalSource {
  constructor(file = process.env.MRGJ_REAL_GOALS_FILE) {
    this.file = file;
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return [];
    const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));

    return Array.isArray(parsed) ? parsed : [];
  }
}

describe('S6 personal-data sweep', () => {
  // risk: privacy — the author's identity or data must never ship to the marketplace
  it('no personal identifiers anywhere in the package', () => {
    const files = layout.allPackageFiles();

    assert.ok(files.length > 0);
    const hits = new PersonalDataSweeper(files, layout.packageDir, new RealGoalSource().load()).scan();

    assert.deepEqual(hits, [], `personal data found:\n${ hits.map(h => `${ h.file }:${ h.line } [${ h.rule }] ${ h.match }`).join('\n') }`);
  });

  it('sweeper rules are live (each rule catches a planted sample)', () => {
    const samples = ['jonathon', 'BYRDZIAK', 'Praxeic', 'ripplecore', 'DataRipple', 'someone@realmail.io', '(415) 555-0134', '/Users/someone/x'];
    const sweeper = new PersonalDataSweeper([], layout.packageDir);

    for (const sample of samples) {
      assert.ok(PersonalDataSweeper.RULES.some(r => r.re.test(sample)), `no rule catches ${ sample }`);
    }
    assert.ok(sweeper.isAllowedEmail('noreply@example.com'));
  });

  // risk: privacy — the publisher's org name must be caught in a shipped file, and the sweep must stay scoped
  it('org:merchantprotocol fires on a planted shipped file; the tests/ harness is outside the sweep', () => {
    const rule = PersonalDataSweeper.RULES.find(r => r.id === 'org:merchantprotocol');

    assert.ok(rule, 'org:merchantprotocol rule missing');
    for (const sample of ['Merchant Protocol', 'merchantprotocol/sulla-desktop', 'MERCHANT  PROTOCOL']) assert.ok(rule.re.test(sample), `rule misses ${ sample }`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrgj-sweep-'));

    try {
      const planted = path.join(dir, 'README.md');

      fs.writeFileSync(planted, '# Demo\nBuilt by Merchant Protocol.\n');
      const hits = new PersonalDataSweeper([planted], dir).scan();

      assert.deepEqual(hits.map(h => `${ h.file }:${ h.line }:${ h.rule }`), ['README.md:2:org:merchantprotocol']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const swept = layout.allPackageFiles();

    assert.ok(!swept.some(f => f.startsWith(path.join(layout.packageDir, 'tests') + path.sep)), 'tests/ must stay out of the shipped-file sweep');
  });
});
