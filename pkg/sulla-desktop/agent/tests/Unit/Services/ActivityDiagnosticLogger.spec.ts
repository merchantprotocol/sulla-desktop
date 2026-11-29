// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import '../../Support/TestHomeEnv';

import { ActivityDiagnosticLogger } from '@pkg/agent/services/ActivityDiagnosticLogger';

class CapturingSink {
  readonly lines: string[] = [];
  debug(message: string): void { this.lines.push(message) }
}

describe('ActivityDiagnosticLogger', () => {
  it('logs a key only when its count changes', () => {
    // risk: observability — unchanged publisher rows flood production logs on every snapshot
    let now = 0;
    const sink = new CapturingSink();
    const logger = new ActivityDiagnosticLogger(sink, () => now);
    logger.publishRow('job#0', 3, 1);
    now += 5_000;
    logger.publishRow('job#0', 3, 2);
    logger.publishRow('job#0', 4, 3);
    logger.publishRow('job:0', 5, 4);

    expect(sink.lines).toEqual([
      '[activity-diag] publisher key=job#0 actionCount=3 version=1',
      '[activity-diag] publisher key=job#0 actionCount=4 version=3',
    ]);
  });

  it('caps output at ten lines per second globally and reports dropped lines', () => {
    // risk: observability — a burst of keys must not flood the log, and dropped lines must stay visible
    let now = 0;
    const sink = new CapturingSink();
    const logger = new ActivityDiagnosticLogger(sink, () => now);
    for (let count = 1; count <= 25; count++) logger.runAction(`job-${ count }#0`, 'tool_start', count);
    expect(sink.lines).toHaveLength(10);

    now = 1_000;
    logger.runAction('later#0', 'request_start', 1);
    expect(sink.lines).toHaveLength(11);
    expect(sink.lines[10]).toBe('[activity-diag] run key=later#0 event=request_start count=1 dropped=15');
  });

  it('releases a finished task key so state does not grow', () => {
    // risk: memory — per-task diagnostic state must be freed when a task finishes
    const sink = new CapturingSink();
    const logger = new ActivityDiagnosticLogger(sink, () => 0);
    logger.spawnTaskKey('job#0');
    logger.runAction('job#0', 'request_start', 1);
    logger.publishRow('job#0', 1, 1);
    expect(logger.trackedEntries).toBe(3);

    logger.clearTaskKey('job#0');
    expect(logger.trackedEntries).toBe(0);
  });
});
