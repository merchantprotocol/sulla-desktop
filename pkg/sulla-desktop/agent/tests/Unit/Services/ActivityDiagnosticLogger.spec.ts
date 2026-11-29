// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../Support/TestHomeEnv';

import { ActivityDiagnosticLogger } from '@pkg/agent/services/ActivityDiagnosticLogger';

class CapturingSink {
  readonly lines: string[] = [];
  debug(message: string): void { this.lines.push(message) }
}

describe('ActivityDiagnosticLogger', () => {
  afterEach(() => vi.useRealTimers());

  it('coalesces each task to one safe diagnostic line per second across all stages', () => {
    // risk: observability and privacy — per-key logs stay rate-limited and contain only approved identifiers/counts.
    vi.useFakeTimers();
    let now = 0;
    const sink = new CapturingSink();
    const logger = new ActivityDiagnosticLogger(sink, () => now);

    logger.spawnTaskKey('job#0');
    logger.runAction('job#0', 'request_start', 1);
    logger.publishRow('job#0', 1, 4);
    logger.spawnTaskKey('other#1');
    logger.runAction('other#1', 'tool_start', 1);
    logger.runAction('job#0 internal prompt', 'tool_start', 99);

    expect(sink.lines).toEqual([
      '[activity-diag] spawn key=job#0',
      '[activity-diag] spawn key=other#1',
    ]);

    now = 1_000;
    vi.advanceTimersByTime(1_000);
    expect(sink.lines.slice(2)).toEqual([
      '[activity-diag] run key=job#0 event=request_start count=1',
      '[activity-diag] run key=other#1 event=tool_start count=1',
    ]);

    now = 2_000;
    vi.advanceTimersByTime(1_000);
    expect(sink.lines.slice(4)).toEqual([
      '[activity-diag] publisher row=job#0 actionCount=1 version=4',
    ]);
    expect(sink.lines.some(line => line.includes('internal prompt'))).toBe(false);
  });

  it('clears pending key diagnostics when a task ends', () => {
    // risk: lifecycle — finished tasks must not leak queued diagnostic state or log after completion.
    vi.useFakeTimers();
    let now = 0;
    const sink = new CapturingSink();
    const logger = new ActivityDiagnosticLogger(sink, () => now);
    logger.spawnTaskKey('job#0');
    logger.runAction('job#0', 'request_start', 1);
    logger.clearTaskKey('job#0');

    logger.spawnTaskKey('job#0');
    expect(sink.lines).toEqual([
      '[activity-diag] spawn key=job#0',
      '[activity-diag] spawn key=job#0',
    ]);

    now = 1_000;
    vi.advanceTimersByTime(1_000);
    expect(sink.lines).toHaveLength(2);
  });
});
