// SPDX-License-Identifier: GPL-2.0-or-later
// S6 Personal-data sweep: no author names, orgs, emails, phone numbers, /Users/ paths or
// real goal text anywhere in the package. Any hit fails.
//
// Real goal text: set MRGJ_REAL_GOALS_FILE to a local JSON file (array of strings) kept
// OUTSIDE the repo to also sweep for the author's actual goal wording. It is never
// committed or printed (hits are reported as "[redacted goal text]").
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
});
