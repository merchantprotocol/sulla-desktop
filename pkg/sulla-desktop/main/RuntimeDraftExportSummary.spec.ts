// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { RuntimeDraftExportSummary } from './RuntimeDraftExportSummary';

// Story: Jonathon reads one summary line per Use Cases scan, not one warning per agent or file, so a Files outage
// cannot flood his logs again (432 failed exports across 3 boots). Failures list at most 5 slugs plus "K more".
// Asked: 2026-12-16 · Source: Product Owner brief for epic "Use Cases sync to Files again"
// Catches: per-agent log lines, a repeated identical line every scan, or an unbounded failure list.
describe('runtime draft export summary', () => {
  const scan = (summary: RuntimeDraftExportSummary, entries: [string, 'exported' | 'unchanged' | 'failed', string?][]) => {
    for (const [slug, result, reason] of entries) summary.record(slug, result, reason);
    summary.endScan();
  };

  it('logs exactly one line for a scan covering many agents', () => {
    const info = vi.fn();
    const summary = new RuntimeDraftExportSummary({ info });
    scan(summary, [['a', 'exported'], ['b', 'exported'], ['c', 'unchanged'], ['d', 'failed', 'Files 503']]);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][0]).toContain('exported 2, unchanged 1, failed 1 (d: Files 503)');
  });

  it('logs nothing for an identical repeat scan, and logs again when the outcome changes', () => {
    const info = vi.fn();
    const summary = new RuntimeDraftExportSummary({ info });
    const entries: [string, 'exported' | 'unchanged' | 'failed', string?][] = [['a', 'failed', 'down']];
    scan(summary, entries);
    scan(summary, entries);
    scan(summary, entries);
    expect(info).toHaveBeenCalledTimes(1);
    scan(summary, [['a', 'exported']]);
    expect(info).toHaveBeenCalledTimes(2);
    expect(info.mock.calls[1][0]).toContain('exported 1, unchanged 0, failed 0');
  });

  it('lists at most 5 failures and counts the rest', () => {
    const info = vi.fn();
    const summary = new RuntimeDraftExportSummary({ info });
    scan(summary, Array.from({ length: 8 }, (_, i): [string, 'failed', string] => [`agent-${ i }`, 'failed', 'Files 503']));
    const line = info.mock.calls[0][0] as string;
    expect(line).toContain('failed 8');
    expect(line).toContain('3 more');
    expect(line.match(/agent-\d/g)).toHaveLength(5);
  });

  it('stays silent for a scan that checked nothing', () => {
    const info = vi.fn();
    new RuntimeDraftExportSummary({ info }).endScan();
    expect(info).not.toHaveBeenCalled();
  });
});
