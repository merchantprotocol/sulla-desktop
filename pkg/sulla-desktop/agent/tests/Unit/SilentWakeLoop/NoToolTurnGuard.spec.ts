// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { describe, expect, it } from 'vitest';
import { AgentGraphRouter } from '../../../nodes/AgentGraphRouter';
import { NoToolTurnGuard, type NoToolTurnParkingPort } from '../../../services/NoToolTurnGuard';

// Epic "Stop the silent wake loop" · acceptance list asked by Jonathon on 2026-12-23 · S5

function setup(extra: Record<string, unknown> = {}) {
  let now = 1_000_000;
  const parked: Array<{ jobId: string; taskIndex: number; reason: string }> = [];
  const blockers: Array<{ threadId: string; blocker: string }> = [];
  const parking: NoToolTurnParkingPort = {
    park:         async(jobId, taskIndex, reason) => { parked.push({ jobId, taskIndex, reason }); return true },
    raiseBlocker: async(threadId, _summary, blocker) => { blockers.push({ threadId, blocker }); return true },
  };
  const guard = new NoToolTurnGuard({ clock: () => now, activity: null, parking, warn: () => undefined });
  const router = new AgentGraphRouter(guard);
  const state: any = {
    messages: [{ role: 'user', content: 'keep going' }],
    metadata: { threadId: 'thread-w', delegatedJobId: 'job-1', delegatedTaskIndex: 0, agent: { status: 'continue' }, ...extra },
  };
  /** One finished model turn that asks to continue. */
  const turn = (hadToolCalls = false, advanceMs = 1_000) => {
    now += advanceMs;
    state.metadata.agent = { status: 'continue' };
    state.metadata.hadToolCalls = hadToolCalls;
    return router.route(state);
  };
  return { guard, state, turn, parked, blockers, advance: (ms: number) => { now += ms } };
}

describe('a worker looping on silent turns is stopped', () => {
  // Story: A worker that keeps answering without ever using a tool is stopped, parked, and its manager told once
  // Asked: 2026-12-23 · Source: S5 of the epic acceptance list (1,000 empty turns an hour inside one graph run)
  // Catches: a tool-less continue loop that never ends, or ends without parking/telling the manager
  it('ends the graph on the 20th tool-less turn, parks the task and posts exactly one blocker', async() => {
    const { guard, state, turn, parked, blockers } = setup();
    guard.beginRun(state.metadata);
    const routes: string[] = [];
    for (let i = 0; i < 20; i++) routes.push(turn());
    expect(routes.slice(0, 19).every(route => route === 'agent')).toBe(true);
    expect(routes[19]).toBe('end');
    expect(state.metadata.stopReason).toBe('no_tool_turns');

    await guard.endRun(state);
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ jobId: 'job-1', taskIndex: 0 });
    expect(blockers).toHaveLength(1);
    expect(blockers[0].threadId).toBe('thread-w');

    // Re-entered without any tool use: parks again, but the manager is not told twice.
    guard.beginRun(state.metadata);
    for (let i = 0; i < 20; i++) turn();
    await guard.endRun(state);
    expect(blockers).toHaveLength(1);
  });

  // Story: a worker that is really working (using tools) is never cut off
  // Asked: 2026-12-23 · Source: S5 ("a tool call resets the count")
  // Catches: the guard killing a busy worker, or a tool call not resetting the count
  it('a tool call resets the count', () => {
    const { guard, state, turn } = setup();
    guard.beginRun(state.metadata);
    for (let i = 0; i < 19; i++) expect(turn()).toBe('agent');
    expect(turn(true)).toBe('agent'); // used a tool
    for (let i = 0; i < 19; i++) expect(turn()).toBe('agent'); // 19 more is still under the limit
    expect(turn()).toBe('end');
  });

  // Catches: turns spread over hours counting as a runaway
  it('does not trip when the turns are spread beyond 10 minutes', () => {
    const { guard, state, turn } = setup();
    guard.beginRun(state.metadata);
    for (let i = 0; i < 40; i++) expect(turn(false, 60_000)).toBe('agent'); // one a minute
  });

  // Story: A human's own chat is never cut off by the runaway guard, only delegated workers are
  // Asked: 2026-12-23 · Source: silent-wake-loop epic review fix R4 ("interactive runs are never cut off")
  // Catches: a chat (including a Claude Code / Codex CLI chat whose tool calls the guard cannot see) being ended, parked or reported after 20 quiet turns
  it('never ends, parks or reports a chat that is not a delegated task', async() => {
    const { guard, state, turn, parked, blockers } = setup({ delegatedJobId: undefined, delegatedTaskIndex: undefined });
    guard.beginRun(state.metadata);
    for (let i = 0; i < 60; i++) expect(turn()).toBe('agent');
    expect(state.metadata.stopReason).toBeUndefined();
    await guard.endRun(state);
    expect(parked).toEqual([]);
    expect(blockers).toEqual([]);
  });

  // Story: A CLI worker (Claude Code / Codex) that runs tools inside its own turn is never cut off as "tool-less"
  // Asked: 2026-12-23 · Source: silent-wake-loop epic review fix R4
  // Catches: provider-managed tool starts not counting as progress, so a busy CLI worker is parked after 20 turns
  it('counts a provider CLI tool start as a tool call and resets the count', () => {
    const { guard, state, router } = (() => { const s = setup(); return { ...s, router: new AgentGraphRouter(s.guard) } })();
    guard.beginRun(state.metadata);
    const cliTurn = (providerTool: boolean) => {
      state.metadata.agent = { status: 'continue' };
      state.metadata.hadToolCalls = false; // no Sulla tool batch
      state.metadata.providerToolCallsThisTurn = providerTool;
      return router.route(state);
    };
    for (let i = 0; i < 19; i++) expect(cliTurn(false)).toBe('agent');
    expect(cliTurn(true)).toBe('agent'); // the CLI ran a tool this turn
    for (let i = 0; i < 19; i++) expect(cliTurn(false)).toBe('agent');
    expect(cliTurn(false)).toBe('end'); // only the 20th tool-less turn since the tool start trips
    expect(state.metadata.stopReason).toBe('no_tool_turns');
  });

  // Catches: the guard cutting a run that finishes normally on its own
  it('does not interfere when the agent is simply done', () => {
    const { guard, state, router } = (() => { const s = setup(); return { ...s, router: new AgentGraphRouter(s.guard) } })();
    guard.beginRun(state.metadata);
    for (let i = 0; i < 30; i++) {
      state.metadata.agent = { status: 'done' };
      expect(router.route(state)).toBe('end');
    }
    expect(state.metadata.stopReason).toBeUndefined();
  });
});
