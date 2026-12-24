// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { describe, expect, it } from 'vitest';
import { DelegatedSilentTurnPolicy } from '../../../services/DelegatedSilentTurnPolicy';
import { DelegatedSilentTurnTracker, type DelegatedSilentTurnPorts } from '../../../services/DelegatedSilentTurnTracker';
import { DormantSilentTurnSettler } from '../../../services/DormantSilentTurnSettler';
import { NoProgressParkDeadline, type DeadlineScheduler } from '../../../services/NoProgressParkDeadline';
import { NoProgressParkNotifier } from '../../../services/NoProgressParkNotifier';
import type { ChatMessage } from '../../../languagemodels/BaseLanguageModel';

// Epic "Stop the silent wake loop" · acceptance S2/S5 asked by Jonathon on 2026-12-23 · review fix R3

const target = { jobId: 'job-9', taskIndex: 2, threadId: 'worker-thread' };
const input = (inputId: string): ChatMessage => ({ role: 'user', content: inputId, metadata: { inputId } } as ChatMessage);

class ManualScheduler implements DeadlineScheduler {
  timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
  setTimeout(callback: () => void, ms: number) { const timer = { callback, ms, cleared: false }; this.timers.push(timer); return timer }
  clearTimeout(handle: unknown) { (handle as { cleared: boolean }).cleared = true }
  fire() { for (const timer of this.timers) if (!timer.cleared) timer.callback() }
}

function liveHarness(opts: { task?: Record<string, any>; raise?: () => Promise<boolean> } = {}) {
  const task: Record<string, any> = { status: 'running', ...opts.task };
  const blockers: Array<{ threadId: string; summary: string; blocker: string }> = [];
  const scheduler = new ManualScheduler();
  const inbox: ChatMessage[] = [];
  let stopped = false;
  let wakeScript: Array<(signal: AbortSignal) => Promise<void> | void> = [];
  const wait = async(_actionable: () => boolean, signal: AbortSignal) => {
    const next = wakeScript.shift();
    if (!next) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    else await next(signal);
  };
  const ports = {
    getTask: async() => task,
    updateTask: async(patch: Record<string, any>) => { for (const [key, value] of Object.entries(patch)) { if (value === undefined) delete task[key]; else task[key] = value } },
    parkTask: async() => { task.status = 'parked' },
    parkAndWaitForWake: wait,
    waitForWake: wait,
    target: () => target,
    aborted: () => stopped,
    returned: async() => false,
    unreadInputs: () => inbox,
    queuedCompletions: () => false,
    settleStaleInput: () => undefined,
  } as unknown as DelegatedSilentTurnPorts;
  const reporter = { raise: opts.raise ?? (async(threadId: string, summary: string, blocker: string) => { blockers.push({ threadId, summary, blocker }); return true }) };
  const notifier = new NoProgressParkNotifier(reporter, 45, () => 5_000, () => undefined);
  const tracker = new DelegatedSilentTurnTracker({}, ports, new DelegatedSilentTurnPolicy(), undefined, notifier, () => new NoProgressParkDeadline(NoProgressParkDeadline.DEFAULT_MS, scheduler));
  return { tracker, task, blockers, scheduler, inbox, script: (...steps: Array<(signal: AbortSignal) => Promise<void> | void>) => { wakeScript = steps }, stop: () => { stopped = true } };
}

describe('a worker parked on [SILENT] tells its manager once and cannot hang forever', () => {
  // Story: When a worker gives up after two [SILENT] turns, its manager gets exactly one blocker instead of waiting forever in silence
  // Asked: 2026-12-23 · Source: S2/S5 + review fix R3
  // Catches: a park that raises no blocker (manager hangs) or raises one on every re-park / stale wake (blocker spam)
  it('posts one blocker per park, none again while still parked, and a fresh one after new input', async() => {
    const h = liveHarness();
    h.script(() => { h.inbox.push(input('new-1')) });
    expect(await h.tracker.parkUntilFreshInput(['old'])).toBe('fresh');
    expect(h.blockers).toHaveLength(1);
    expect(h.blockers[0].threadId).toBe('worker-thread');
    expect(h.task.noProgressBlockerPostedAt).toBeUndefined(); // new input cleared the marker

    // It goes quiet again: the manager is told about THIS park too.
    h.inbox.length = 0;
    h.script(() => { h.inbox.push(input('new-2')) });
    await h.tracker.parkUntilFreshInput(['new-1']);
    expect(h.blockers).toHaveLength(2);
  });

  it('does not post a second blocker when the same park is entered again without new input', async() => {
    const h = liveHarness({ task: { noProgressBlockerPostedAt: 1_000 } });
    h.script(() => { h.inbox.push(input('new')) });
    await h.tracker.parkUntilFreshInput(['old']);
    expect(h.blockers).toEqual([]);
  });

  it('keeps parking even when the blocker cannot be posted', async() => {
    const h = liveHarness({ raise: async() => { throw new Error('messaging down') } });
    h.script(() => { h.inbox.push(input('new')) });
    expect(await h.tracker.parkUntilFreshInput(['old'])).toBe('fresh');
    expect(h.task.noProgressBlockerPostedAt).toBeUndefined();
  });

  // Story: A parked worker that hears nothing for 45 minutes settles as blocked so its manager always gets a result
  // Catches: a no_progress_park with no timer (manager waits forever), or the timer waking the model instead of settling
  it('settles as blocked when 45 minutes pass with nothing new, without another model turn', async() => {
    const h = liveHarness();
    const parked = h.tracker.parkUntilFreshInput(['old']);
    await new Promise(resolve => setImmediate(resolve));
    expect(h.scheduler.timers).toHaveLength(1);
    expect(h.scheduler.timers[0].ms).toBe(45 * 60_000);
    h.scheduler.fire();
    expect(await parked).toBe('timed_out');
    const summary = h.tracker.timeoutSummary();
    expect(summary).toContain('job-9');
    expect(summary).toContain('45 minutes');
    expect(h.scheduler.timers[0].cleared).toBe(true);
  });

  // Catches: the deadline firing after the worker already got new input or was stopped (a working task settled as blocked)
  it('does not time out when new input arrives first, and cancels the timer', async() => {
    const h = liveHarness();
    h.script(() => { h.inbox.push(input('new')) });
    expect(await h.tracker.parkUntilFreshInput(['old'])).toBe('fresh');
    expect(h.scheduler.timers[0].cleared).toBe(true);
  });

  it('reports a stop request while parked as stopped, not timed out', async() => {
    const h = liveHarness();
    h.script(() => { h.stop() });
    expect(await h.tracker.parkUntilFreshInput(['old'])).toBe('stopped');
    expect(h.scheduler.timers[0].cleared).toBe(true);
  });
});

describe('a restarted worker (dormant wake) that answers only [SILENT]', () => {
  // Story: After an app restart a parked worker that answers [SILENT] again still tells its manager exactly once
  // Asked: 2026-12-23 · Source: S2 ("restart while parked") + review fix R3
  // Catches: the dormant path parking silently with no blocker, or posting a new blocker on every dormant wake
  it('raises one blocker for the park, and not again on the next dormant wake', async() => {
    const task: Record<string, any> = { status: 'running', threadId: 'worker-thread', reminderSent: false, autoParkCount: 0, silentTurnCount: 0 };
    const blockers: string[] = [];
    const ports = {
      getTask: async() => task,
      updateJobTask: async(_job: string, _index: number, patch: Record<string, any>) => { for (const [key, value] of Object.entries(patch)) { if (value === undefined) delete task[key]; else task[key] = value } },
      markJobMessagesDelivered: async() => undefined,
    } as any;
    const probe = { silentOnly: () => true, toolCallsMade: () => false, turnInputIds: ['m-1'] } as any;
    const notifier = new NoProgressParkNotifier({ raise: async(threadId: string) => { blockers.push(threadId); return true } }, 45, () => 7_000, () => undefined);
    const settler = new DormantSilentTurnSettler(ports, new DelegatedSilentTurnPolicy(), () => probe, notifier);

    await settler.begin({}, {}, { ...task }).settle('job-9', 2);
    expect(blockers).toEqual(['worker-thread']);
    expect(task.waitReason).toBe(DelegatedSilentTurnPolicy.WAIT_REASON);

    await settler.begin({}, {}, { ...task }).settle('job-9', 2); // a stale/duplicate wake of the same park
    expect(blockers).toHaveLength(1);
  });
});
