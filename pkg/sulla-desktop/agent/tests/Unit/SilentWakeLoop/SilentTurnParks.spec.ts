// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { DelegatedSilentTurnPolicy } from '../../../services/DelegatedSilentTurnPolicy';
import { DelegatedSilentTurnTracker, type DelegatedSilentTurnPorts } from '../../../services/DelegatedSilentTurnTracker';
import { DelegatedTurnSettlementPolicy } from '../../../services/DelegatedTurnSettlementPolicy';
import { SilentReplyClassifier } from '../../../services/SilentReplyClassifier';
import type { ChatMessage } from '../../../languagemodels/BaseLanguageModel';

// Epic "Stop the silent wake loop" · acceptance list asked by Jonathon on 2026-12-23 · S2

const base = { returned: false, openChildren: 0, pendingWait: false };

describe('a worker that answers only [SILENT]', () => {
  // Story: A worker that ends a turn with only [SILENT] gets one reminder, then parks (no retry loop)
  // Asked: 2026-12-23 · Source: S2 of the epic acceptance list
  // Catches: [SILENT] counted as progress or a result, or reminded again every turn
  it('is reminded once, then parked, never failed', () => {
    const policy = new DelegatedTurnSettlementPolicy();
    expect(policy.decide({ ...base, reminderSent: false, finalText: '[SILENT]' })).toBe('remind');
    expect(policy.decide({ ...base, reminderSent: true, finalText: '[SILENT]' })).toBe('silent_park');
    // Silent twice in a row parks even if the reminder flag was lost (restart).
    expect(policy.decide({ ...base, reminderSent: false, finalText: '[SILENT]', silentOnly: true, silentTurnCount: 2 })).toBe('silent_park');
  });

  // Catches: a real answer that mentions the token being swallowed as silent
  it('treats a real answer or a wrapper-only [SILENT] correctly', () => {
    const classifier = new SilentReplyClassifier();
    expect(classifier.isSilentOnly('[SILENT]')).toBe(true);
    expect(classifier.isSilentOnly('  [silent]\n<AGENT_DONE>\nNeeds user input: no\n</AGENT_DONE>')).toBe(true);
    expect(classifier.isSilentOnly('Build finished. I will stay [SILENT] on the rest.')).toBe(false);
    expect(classifier.isSilentOnly('')).toBe(false);
  });

  // Catches: a silent turn hiding a finished task or a live child/wait
  it('does not park a task that is returned, waiting or has children', () => {
    const policy = new DelegatedTurnSettlementPolicy();
    expect(policy.decide({ ...base, returned: true, reminderSent: true, finalText: '[SILENT]' })).toBe('terminal');
    expect(policy.decide({ ...base, openChildren: 1, reminderSent: true, finalText: '[SILENT]' })).toBe('child_park');
    expect(policy.decide({ ...base, pendingWait: true, reminderSent: true, finalText: '[SILENT]' })).toBe('wait_park');
  });
});

function msg(inputId: string, role: ChatMessage['role'] = 'user'): ChatMessage {
  return { role, content: `input ${ inputId }`, metadata: { inputId } } as ChatMessage;
}

function trackerHarness(options: { task?: Record<string, any>; inbox?: ChatMessage[]; wakes?: Array<() => void> } = {}) {
  const task: Record<string, any> = { status: 'running', ...options.task };
  const inbox: ChatMessage[] = options.inbox ?? [];
  const wakes = options.wakes ?? [];
  const settled: ChatMessage[][] = [];
  let waits = 0;
  const wait = async() => {
    waits++;
    const next = wakes.shift();
    if (!next) throw new Error('parked forever: no further wake scripted');
    next();
  };
  const ports: DelegatedSilentTurnPorts = {
    getTask:          async() => task,
    updateTask:       async(patch: Record<string, any>) => { for (const [key, value] of Object.entries(patch)) { if (value === undefined) delete task[key]; else task[key] = value } },
    parkTask:         async() => { task.status = 'parked' },
    parkAndWaitForWake: async() => wait(),
    waitForWake:      async() => wait(),
    aborted:          () => false,
    returned:         async() => false,
    unreadInputs:     () => inbox,
    queuedCompletions: () => false,
    settleStaleInput: (messages: any) => { settled.push(messages) },
  } as any;
  const tracker = new DelegatedSilentTurnTracker({}, ports);
  return { tracker, task, inbox, settled, waits: () => waits };
}

describe('a parked silent worker only wakes for a genuinely new event', () => {
  // Story: After parking on [SILENT] the worker makes no model call until something new arrives
  // Asked: 2026-12-23 · Source: S2 ("no model call until a genuinely new event")
  // Catches: a wake that re-offers the already-read message running another model turn
  it('retires a re-offered, already-read input and keeps waiting', async() => {
    const old = msg('m-old');
    const h = trackerHarness({
      inbox: [old],
      // First wake re-offers only the old message; second wake brings a new one.
      wakes: [() => undefined, () => { h.inbox.push(msg('m-new')) }],
    });
    await h.tracker.parkUntilFreshInput(['m-old']);
    expect(h.task.waitReason).toBe(DelegatedSilentTurnPolicy.WAIT_REASON);
    expect(h.task.consumedInputIds).toContain('m-old');
    expect(h.settled).toHaveLength(1); // the stale re-offer was retired without a turn
    expect(h.waits()).toBe(2); // it kept waiting and only left on the new message
  });

  // Catches: counters not reset, so a real new message gets "parked" on its first silent reply
  it('resets the silent counters when a new event arrives', async() => {
    const h = trackerHarness({
      task:  { reminderSent: true, autoParkCount: 1, silentTurnCount: 2 },
      wakes: [() => { h.inbox.push(msg('m-new')) }],
    });
    await h.tracker.parkUntilFreshInput(['m-old']);
    expect(h.task).toMatchObject({ reminderSent: false, autoParkCount: 0, silentTurnCount: 0 });
  });

  // Catches: the parked state or consumed ids kept only in memory, so a restart wakes it for old input
  it('keeps the park and consumed ids on the task record so a restart ignores the old wake', () => {
    const policy = new DelegatedSilentTurnPolicy();
    const patch = policy.parkPatch({ consumedInputIds: ['a'] }, ['b']);
    const record = { status: 'parked', ...patch };
    expect(policy.isNoProgressPark(record)).toBe(true);
    expect(policy.isStaleWake(record, ['a', 'b'])).toBe(true); // only consumed ids: ignore
    expect(policy.isStaleWake(record, ['b', 'c'])).toBe(false); // one new id: run
    expect(policy.isStaleWake(record, [])).toBe(false); // id-less wake may be a real event
  });
});
