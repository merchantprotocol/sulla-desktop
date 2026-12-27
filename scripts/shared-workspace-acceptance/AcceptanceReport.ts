// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CleanupOutcome } from './CleanupLedger';
import type { DiskReading } from './DiskFloorGuard';
import type { W1Result } from './W1LatencyScenario';
import type { W2Result } from './W2JoinScenario';
import type { W3Result } from './W3DiskScenario';
import type { W8Result } from './W8CoexistenceScenario';

export interface AcceptanceReportData {
  schemaVersion: 1;
  runToken:      string;
  startedAt:     string;
  finishedAt?:   string;
  repo:          string;
  mode:          string;
  options:       Record<string, unknown>;
  diskAtStart:   DiskReading[];
  results:       { w1?: W1Result; w7?: W1Result; w2?: W2Result; w3?: W3Result; w8?: W8Result };
  errors:        Record<string, string>;
  cleanup:       CleanupOutcome[];
  pass:          boolean;
}

/** Renders the run as JSON (stdout / --json-out) plus a short human table (stderr). */
export class AcceptanceReport {
  constructor(readonly data: AcceptanceReportData) {}

  finish(cleanup: CleanupOutcome[]): void {
    this.data.finishedAt = new Date().toISOString();
    this.data.cleanup = cleanup;
    const verdicts = Object.values(this.data.results).map(result => result?.pass);
    this.data.pass = verdicts.length > 0 && verdicts.every(Boolean) && !Object.keys(this.data.errors).length && cleanup.every(outcome => outcome.ok);
  }

  json(): string {
    return `${ JSON.stringify(this.data, null, 2) }\n`;
  }

  table(): string {
    const rows: [string, string, string, string][] = [['Check', 'Measured', 'Limit', 'Result']];
    const { w1, w7, w2, w3, w8 } = this.data.results;
    for (const [name, result] of [['W1', w1], ['W7', w7]] as const) {
      if (!result) continue;
      for (const level of result.levels) {
        const median = level.firstVisibleTextMs.median;
        rows.push([`${ name } ${ level.agents } agents`, `${ median ?? '-' } ms median first token (${ level.samples.length } samples, ${ level.load.peakActive } running)`,
          level === result.levels[0] ? 'baseline' : `<= ${ result.maxRatio }x`, level.ratio === null ? (level.pass ? 'baseline' : 'FAIL') : `${ level.ratio }x ${ level.pass ? 'PASS' : 'FAIL' }`]);
      }
    }
    if (w2) rows.push(['W2 join', `${ w2.totalMs.max ?? '-' } ms worst of ${ w2.joins.length } (median ${ w2.totalMs.median ?? '-' } ms); clone/install evidence: ${ w2.joins.some(join => join.stateChanges.length || join.processOffenders.length) ? 'YES' : 'none' }`, `< ${ w2.limitMs } ms, no clone/install`, w2.pass ? 'PASS' : 'FAIL']);
    if (w3) rows.push([`W3 disk (${ w3.mode })`, `${ w3.perAgentMb ?? '-' } MB per extra agent over ${ w3.extraAgents }`, `< ${ w3.limitMb } MB`, w3.pass ? 'PASS' : 'FAIL']);
    if (w8) rows.push(['W8 coexist', `${ w8.sandboxContainers } sandbox containers, ${ w8.violations.length } violation(s)`, '0 violations', w8.pass ? 'PASS' : 'FAIL']);
    for (const [name, message] of Object.entries(this.data.errors)) rows.push([name.toUpperCase(), message.slice(0, 120), '', 'ERROR']);
    const failedCleanup = this.data.cleanup.filter(outcome => !outcome.ok);
    rows.push(['Cleanup', `${ this.data.cleanup.length - failedCleanup.length }/${ this.data.cleanup.length } undone`, 'all', failedCleanup.length ? 'FAIL' : 'OK']);
    const widths = rows[0].map((_, column) => Math.min(70, Math.max(...rows.map(row => row[column].length))));
    const lines = rows.map(row => row.map((cell, column) => cell.slice(0, widths[column]).padEnd(widths[column])).join('  '));
    lines.splice(1, 0, widths.map(width => '-'.repeat(width)).join('  '));
    for (const outcome of failedCleanup) lines.push(`cleanup failed: ${ outcome.label }: ${ outcome.error }`);
    lines.push(`Overall: ${ this.data.pass ? 'PASS' : 'FAIL' }`);
    return `${ lines.join('\n') }\n`;
  }
}
