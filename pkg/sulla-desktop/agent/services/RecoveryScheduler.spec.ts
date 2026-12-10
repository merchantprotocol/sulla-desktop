// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';
import { RecoveryScheduler, type RecoveryStageName } from './RecoveryScheduler';

describe('RecoveryScheduler', () => {
  // Story: Jonathon can wake Sulla without recovery running more than three items at once, losing work, or dispatching the same item twice
  // Asked: 2026-12-10 · Source: ACCEPTANCE-wake-load.md W1 and epic brief S4
  // Catches: recovery exceeding its pressure cap, dropping queued work, or replaying a duplicate identity
  it('drains twenty recovery items once each with peak concurrency three', async() => {
    const scheduler = new RecoveryScheduler({ concurrency: 99, log: () => undefined });
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const tasks = Array.from({ length: 20 }, (_, index) => ({
      id: `resume-${index}`,
      run: async() => {
        started.push(`resume-${index}`);
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>(resolve => releases.push(resolve));
        active--;
      },
    }));

    const done = scheduler.runStage({ name: 'resumes', tasks: [...tasks, tasks[0]], concurrency: 20 });
    while (started.length < 20) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      releases.shift()!();
      await Promise.resolve();
    }
    while (releases.length) releases.shift()!();
    await done;

    expect(peak).toBe(3);
    expect(started).toHaveLength(20);
    expect(new Set(started).size).toBe(20);
  });

  // Story: Jonathon can wake Sulla and have connectivity, interrupted runs, then workflow catch-up recover in that order
  // Asked: 2026-12-10 · Source: ACCEPTANCE-wake-load.md W1 and epic brief S4
  // Catches: a later recovery lane starting before an earlier lane has settled
  it('completes connectivity, resumes, and workflow stages in order', async() => {
    const scheduler = new RecoveryScheduler({ log: () => undefined });
    const observed: RecoveryStageName[] = [];
    await scheduler.runStages((['workflow', 'resumes', 'connectivity'] as RecoveryStageName[]).map(name => ({
      name,
      tasks: [{ id: name, run: () => { observed.push(name); } }],
    })));
    expect(observed).toEqual(['connectivity', 'resumes', 'workflow']);
  });
});
