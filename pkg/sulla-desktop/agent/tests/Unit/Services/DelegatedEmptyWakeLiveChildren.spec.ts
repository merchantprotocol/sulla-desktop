// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: A manager whose workers are still running is not failed for an empty wake turn; its completions are kept and re-delivered.
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), Story 5, Jonathon's request via the Product Owner
// Catches: "Delegated wake turn produced no assistant output after retry" killing a manager that still has live children.
// Note: EXPECTED to fail on the epic head until the empty-wake fix lands (emptyTurnAction returns 'fail' at the 3rd empty wake).

import { describe, expect, it } from 'vitest';

import { DelegatedFreshTurnRunner, type DelegatedFreshTurnPorts } from '../../../services/DelegatedFreshTurnRunner';
import { DelegatedWakeSettlementPolicy } from '../../../services/DelegatedWakeSettlementPolicy';
import { TurnOutputCounter } from '../../../services/TurnOutputCounter';

describe('empty wake with live children (Story 5)', () => {
  it('does not fail a manager with live children on its third empty wake', () => {
    // risk: after 3 empty wakes a manager waiting on live workers is killed and its workers' results are stranded
    const action = new DelegatedWakeSettlementPolicy().emptyTurnAction({ liveChildren: 2, pendingWait: false, consecutiveEmptyWakes: 3, pendingCompletions: 1 });

    expect(action).not.toBe('fail');
  });

  it('retries the manager and keeps its child completions instead of failing the job', async() => {
    // risk: Coding Manager job dies with the child's completion rerouted/lost while the child is still live
    const entry = { jobId: 'child-1', taskIndex: 0 };
    const state: any = {
      messages: [
        { role: 'user', content: 'brief' }, { role: 'assistant', content: 'launched workers' },
        { role: 'user', content: 'child finished', metadata: { source: 'sub_agent_completion', completionEntries: [entry] } },
      ],
      metadata: { lastActivityMs: 500 },
    };
    const job: any = { id: 'job-5', tasks: [{ status: 'running', emptyWakeCount: 2 }] };
    const rerouted: unknown[] = [];
    const calls: string[] = [];
    const ports: DelegatedFreshTurnPorts = {
      jobId: 'job-5', taskIndex: 0, threadId: 'thread-5', state,
      prepare: () => {}, execute: async() => state, returnedTask: async() => undefined,
      getJob: async() => job, openChildren: async() => 2, pendingWait: async() => undefined,
      updateJobTask: async(_id, index, patch) => { Object.assign(job.tasks[index], patch) },
      endWakeTurn: async() => { calls.push('endWakeTurn') }, waitForWake: async() => { calls.push('waitForWake') },
      resume: async() => { calls.push('resume') },
      rerouteCompletions: async(_job, _index, _reason, entries) => { rerouted.push(...entries) },
      acknowledgeCompletions: async() => {},
    };

    // After the first park the (fake) manager answers; the point is the first empty wake must not throw.
    let executions = 0;
    ports.execute = async() => {
      executions++;
      if (executions > 2) { state.messages.push({ role: 'assistant', content: 'reviewed' }); new TurnOutputCounter(state.metadata).record() }
      return state;
    };
    const outcome = await new DelegatedFreshTurnRunner(ports).run(state).then(() => 'ok', (error: Error) => error.message);

    expect(outcome, 'a manager with live children must be parked and retried, not failed').not.toMatch(/produced no assistant output after retry/);
    expect(rerouted, 'child completions stay owned by the manager').toEqual([]);
  });
});
