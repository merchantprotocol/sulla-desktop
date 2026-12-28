// SPDX-License-Identifier: GPL-2.0-or-later
// Judges the journal.json writes a page made on open against the one write the timezone
// seeder is allowed: settings.timezone filled with the browser zone, every other field
// byte-identical (same JSON serialization, key order included) to the journal before open.
export class JournalTimezoneSeedAudit {
  constructor({ before, journalPath = 'journal.json' }) {
    this.before = typeof before === 'string' ? JSON.parse(before) : before;
    this.journalPath = journalPath;
  }

  withoutTimezone(journal) {
    const copy = JSON.parse(JSON.stringify(journal));

    if (copy && copy.settings && typeof copy.settings === 'object') delete copy.settings.timezone;

    return copy;
  }

  /** Field-by-field differences outside settings.timezone (top-level and settings keys). */
  otherDifferences(after) {
    const a = this.withoutTimezone(this.before);
    const b = this.withoutTimezone(after);
    const diffs = [];
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);

    for (const key of keys) {
      if (key === 'settings') {
        for (const sk of new Set([...Object.keys(a.settings ?? {}), ...Object.keys(b.settings ?? {})])) {
          if (JSON.stringify(a.settings?.[sk]) !== JSON.stringify(b.settings?.[sk])) diffs.push(`settings.${ sk }`);
        }
      } else if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
        diffs.push(key);
      }
    }
    if (diffs.length === 0 && JSON.stringify(a) !== JSON.stringify(b)) diffs.push('(key order)');

    return diffs;
  }

  /** @returns {string[]} problems; empty when writes are none, or exactly the one allowed seed. */
  check(writes, browserZone, { expectSeed }) {
    const problems = [];
    const journalWrites = writes.filter(w => w.path === this.journalPath);
    const others = writes.filter(w => w.path !== this.journalPath);

    if (others.length) problems.push(`unexpected writes to ${ others.map(w => w.path).join(', ') }`);
    if (!expectSeed) {
      if (journalWrites.length) problems.push(`expected no journal write, got ${ journalWrites.length }`);

      return problems;
    }
    if (journalWrites.length > 1) problems.push(`expected at most one journal seed write, got ${ journalWrites.length }`);
    for (const w of journalWrites) {
      const after = JSON.parse(w.content);

      if (after?.settings?.timezone !== browserZone) problems.push(`seed wrote settings.timezone=${ JSON.stringify(after?.settings?.timezone) }, expected ${ browserZone }`);
      const diffs = this.otherDifferences(after);

      if (diffs.length) problems.push(`seed changed fields other than settings.timezone: ${ diffs.join(', ') }`);
    }

    return problems;
  }
}
