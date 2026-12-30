// SPDX-License-Identifier: GPL-2.0-or-later
// Scans every shipped package file (tests/ harness excluded via PackageLayout.allPackageFiles) for personal identifiers and data shapes.
import fs from 'node:fs';
import path from 'node:path';

export class PersonalDataSweeper {
  static RULES = Object.freeze([
    { id: 'name:jonathon', re: /jonathon/i },
    { id: 'name:byrdziak', re: /byrdziak/i },
    { id: 'org:praxeic', re: /praxeic/i },
    { id: 'org:ripplecore', re: /ripplecore/i },
    { id: 'org:dataripple', re: /dataripple/i },
    { id: 'org:merchantprotocol', re: /merchant\s*protocol/i },
    { id: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/ },
    { id: 'phone', re: /(?<![\w.#-])(?:\+?1[\s.-]?)?\(?[2-9]\d{2}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w-])/ },
    { id: 'path:/Users/', re: /\/Users\/[A-Za-z0-9._-]+/ },
    { id: 'path:/home/', re: /\/home\/(?!sulla\b)[A-Za-z0-9._-]+\// },
  ]);

  // Generic, non-personal addresses that are allowed (documentation placeholders).
  static ALLOWED_EMAILS = Object.freeze([/@example\.(com|org|net)$/i, /^noreply@/i, /@sulladesktop\.com$/i]);

  constructor(files, packageDir, realGoalTexts = []) {
    this.files = files;
    this.packageDir = packageDir;
    this.realGoalTexts = realGoalTexts.filter(t => typeof t === 'string' && t.trim().length >= 12);
  }

  isAllowedEmail(match) {
    return PersonalDataSweeper.ALLOWED_EMAILS.some(re => re.test(match));
  }

  scan() {
    const hits = [];

    for (const file of this.files) {
      const text = fs.readFileSync(file, 'utf8');
      const rel = path.relative(this.packageDir, file);
      const lines = text.split('\n');

      lines.forEach((line, i) => {
        for (const rule of PersonalDataSweeper.RULES) {
          const g = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${ rule.re.flags }g`);

          for (const m of line.matchAll(g)) {
            if (rule.id === 'email' && this.isAllowedEmail(m[0])) continue;
            hits.push({ file: rel, line: i + 1, rule: rule.id, match: m[0].slice(0, 60) });
          }
        }
        for (const goal of this.realGoalTexts) {
          if (line.toLowerCase().includes(goal.toLowerCase())) hits.push({ file: rel, line: i + 1, rule: 'real-goal-text', match: '[redacted goal text]' });
        }
      });
    }

    return hits;
  }
}
