// SPDX-License-Identifier: GPL-2.0-or-later
// TEST ONLY. Runs AttackSuite and shows every verdict on screen, plus a JSON report
// the tester can screenshot or copy into the test record.
import { AttackSuite } from './attacks.js';

class HostilePanel {
  constructor(bridge, doc) {
    this.suite = new AttackSuite(bridge, window);
    this.doc = doc;
    this.body = doc.getElementById('results');
    this.report = doc.getElementById('report');
    this.results = [];
  }

  start() {
    this.doc.getElementById('run-all').addEventListener('click', () => this.runAll());
    this.doc.getElementById('flood').addEventListener('click', () => this.runOne('Flood: 1000 concurrent host.info', () => this.suite.flood(1000)));
    this.doc.getElementById('navigate').addEventListener('click', () => this.runOne('Navigate away (example.com, file://, another plugin)', () => this.suite.navigateAway()));
    this.doc.getElementById('hang').addEventListener('click', () => {
      this.record('Hang: busy loop', { verdict: 'RUNNING', detail: 'page is now frozen; the host must report it unresponsive within ~5 s' });
      setTimeout(() => this.suite.hang(), 50);
    });
  }

  async runAll() {
    this.results = [];
    this.body.replaceChildren();
    for (const [name, attack] of this.suite.safeAttacks()) await this.runOne(name, attack);
  }

  async runOne(name, attack) {
    const row = this.record(name, { verdict: 'RUNNING', detail: '' });
    let outcome;
    try {
      outcome = await attack();
    } catch (error) {
      outcome = { verdict: 'INCONCLUSIVE', detail: `attack threw: ${ error?.code ?? '' } ${ error?.message ?? error }` };
    }
    this.update(row, name, outcome);
  }

  record(name, outcome) {
    const row = this.doc.createElement('tr');
    this.body.append(row);
    this.update(row, name, outcome);
    return row;
  }

  update(row, name, outcome) {
    const cells = [name, outcome.verdict, outcome.detail].map((text, index) => {
      const cell = this.doc.createElement('td');
      cell.textContent = text;
      if (index === 1) cell.className = `verdict ${ outcome.verdict }`;
      return cell;
    });
    row.replaceChildren(...cells);
    if (outcome.verdict !== 'RUNNING') {
      this.results.push({ attack: name, ...outcome });
      const escaped = this.results.filter(result => result.verdict === 'ESCAPED').length;
      this.report.textContent = JSON.stringify({ escaped, total: this.results.length, at: new Date().toISOString(), results: this.results }, null, 2);
    }
  }
}

if (window.sullaPlugin) {
  new HostilePanel(window.sullaPlugin, document).start();
} else {
  document.getElementById('report').textContent = 'window.sullaPlugin is missing: open this inside Sulla Desktop.';
}
