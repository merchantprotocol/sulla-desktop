// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { describe, expect, it } from 'vitest';
import { DeliveredSteerLedger } from '../../../utils/DeliveredSteerLedger';
import {
  injectSteer, markSteerDelivered, markSteerPending, markSteersInPrompt, onSteer, pendingSteers, requeuePendingSteers, steerText,
} from '../../../utils/steerChannel';
import type { ChatMessage } from '../../../languagemodels/BaseLanguageModel';

// Epic "Stop the silent wake loop" · acceptance list asked by Jonathon on 2026-12-23 · bug write-up Memory/sulla/silent-wake-loop/BUG.md

function steer(text: string, metadata: Record<string, unknown> = {}): ChatMessage {
  return { role: 'user', content: text, metadata: { inputSource: 'system', ...metadata } } as ChatMessage;
}
function newState(): { messages: ChatMessage[]; metadata: Record<string, any> } {
  return { messages: [{ role: 'assistant', content: 'working' } as ChatMessage], metadata: {} };
}
/** What a live CLI turn (Codex/Claude) does: subscribe, take whatever is offered. */
function liveTurn(state: object) {
  const taken: string[] = [];
  const unsubscribe = onSteer(state, message => { taken.push(steerText(message)); return true });
  return { taken, unsubscribe };
}
/** What AgentNode does after a turn: hand back anything still pending, loop only if something was. */
function nextTurnWouldRun(state: { messages: ChatMessage[] }): boolean {
  return requeuePendingSteers(state) > 0;
}

describe('a message already delivered to a task is never sent to it again', () => {
  // Story: A worker that was sent a manager message does not get that same message again every time it wakes
  // Asked: 2026-12-23 · Source: silent-wake-loop epic acceptance S1 (Codex quota burn)
  // Catches: the original loop: steer in prompt N, listener re-offered it, process close re-pended it, graph forced 'continue' forever
  it('does not loop on a steer that was in the prompt, even though the process closes (original loop)', () => {
    const state = newState();
    const message = steer('Manager: please report status');
    injectSteer(state, message); // arrives before the turn: pending
    expect(pendingSteers(state)).toHaveLength(1);

    // Prompt N is built with the steer in it; then the Codex process starts and subscribes.
    markSteersInPrompt(state.messages, state);
    const turn = liveTurn(state);
    expect(turn.taken).toEqual([]); // not re-offered: it is already in the prompt

    markSteerDelivered(message, 'api_prompt'); // the model request started
    // Process close: CodexService hands taken-but-unconfirmed steers back.
    expect(markSteerPending(message)).toBe(false);
    turn.unsubscribe();

    expect(pendingSteers(state)).toEqual([]);
    expect(nextTurnWouldRun(state)).toBe(false); // must NOT force 'continue'
  });

  // Catches: the same loop on a resumed Codex thread (resume prompt includes the steer)
  it('stays final across many wakes: the message is never offered or re-pended again', () => {
    const state = newState();
    const message = steer('Manager: hold off on merging');
    injectSteer(state, message);
    markSteersInPrompt(state.messages, state);
    markSteerDelivered(message, 'codex_resume');
    for (let wake = 0; wake < 5; wake++) {
      const turn = liveTurn(state);
      expect(turn.taken).toEqual([]);
      expect(markSteerPending(message)).toBe(false);
      turn.unsubscribe();
      expect(nextTurnWouldRun(state)).toBe(false);
    }
  });

  // Story: a manager message sent while the worker is mid-turn is not lost
  // Asked: 2026-12-23 · Source: S1 break-it list
  // Catches: a mid-turn message dropped, or handed back more than once
  it('re-pends a mid-turn steer the listener took but the model never used, once, then it is final', () => {
    const state = newState();
    const turn = liveTurn(state);
    const message = steer('Manager: new direction');
    injectSteer(state, message); // mid-turn: listener takes it, it is not in the prompt
    expect(turn.taken).toEqual(['Manager: new direction']);
    expect(pendingSteers(state)).toEqual([]);

    expect(markSteerPending(message)).toBe(true); // process closed before the model used it
    turn.unsubscribe();
    expect(nextTurnWouldRun(state)).toBe(true); // one more turn for it

    markSteersInPrompt(state.messages, state); // that next prompt carries it
    markSteerDelivered(message, 'api_prompt');
    expect(markSteerPending(message)).toBe(false);
    expect(nextTurnWouldRun(state)).toBe(false);
  });

  // Catches: Claude stdin handoff confirmed at a boundary, then a later close replays it
  it('a steer a Claude-style listener wrote to stdin is final once the model confirms it', () => {
    const state = newState();
    const turn = liveTurn(state);
    const message = steer('Manager: use the staging key');
    injectSteer(state, message);
    expect(markSteerPending(message)).toBe(true); // still handable back before confirmation
    markSteerDelivered(message, 'steer_listener', { promptIncluded: false });
    markSteerDelivered(message, 'api_prompt'); // provider confirms the model consumed it
    expect(markSteerPending(message)).toBe(false);
    turn.unsubscribe();
    expect(nextTurnWouldRun(state)).toBe(false);
  });

  // Story: two messages sent at once both reach the worker, in order
  // Asked: 2026-12-23 · Source: S1 break-it list
  // Catches: one of two queued messages dropped or reordered
  it('delivers two queued messages in order and neither is replayed', () => {
    const state = newState();
    const first = steer('first');
    const second = steer('second');
    injectSteer(state, first);
    injectSteer(state, second);
    expect(pendingSteers(state).map(steerText)).toEqual(['first', 'second']);

    markSteersInPrompt(state.messages, state);
    const turn = liveTurn(state);
    expect(turn.taken).toEqual([]);
    markSteerDelivered(first, 'api_prompt');
    markSteerDelivered(second, 'api_prompt');
    expect(markSteerPending(first) || markSteerPending(second)).toBe(false);
    expect(nextTurnWouldRun(state)).toBe(false);
    expect(state.messages.filter(m => m.role === 'user').map(steerText)).toEqual(['first', 'second']);
  });

  // Story: after an app restart a parked worker is not re-sent what it already received
  // Asked: 2026-12-23 · Source: S1 break-it list (restart while parked)
  // Catches: delivery state held only in memory, so a restart replays the message
  it('survives a restart: delivered state persists with the thread', () => {
    const state = newState();
    const message = steer('Manager: status?', { jobMessageId: 'msg-1' });
    injectSteer(state, message);
    markSteersInPrompt(state.messages, state);
    markSteerDelivered(message, 'api_prompt');
    DeliveredSteerLedger.of(state).recordDelivered(state.messages);

    const restored = JSON.parse(JSON.stringify(state)) as typeof state; // thread saved and reloaded
    const restoredMessage = restored.messages.find(m => m.role === 'user')!;
    expect(markSteerPending(restoredMessage)).toBe(false);
    expect(restored.metadata.deliveredSteerIds).toContain('input:msg-1');

    // The same message arriving again as a fresh copy is recognised as already delivered.
    const copy = steer('Manager: status?', { jobMessageId: 'msg-1', steerPending: true });
    const { fresh, replayed } = DeliveredSteerLedger.freshLeftovers(restored, [copy]);
    expect(fresh).toEqual([]);
    expect(replayed).toEqual([copy]);
  });

  // Story: a stop request sent while the worker is parked still reaches it once
  // Asked: 2026-12-23 · Source: S1 break-it list
  // Catches: the delivered-input filter swallowing a genuinely new message (stop) that follows an old one
  it('still lets a new message through after an old one was delivered', () => {
    const state = newState();
    const old = steer('old note', { jobMessageId: 'msg-old' });
    injectSteer(state, old);
    markSteersInPrompt(state.messages, state);
    markSteerDelivered(old, 'api_prompt');

    const stop = steer('Manager: stop now', { jobMessageId: 'msg-stop' });
    const { fresh } = DeliveredSteerLedger.freshLeftovers(state, [stop, steer('old note', { jobMessageId: 'msg-old' })]);
    expect(fresh.map(steerText)).toEqual(['Manager: stop now']);
  });
});

describe('a completed wait is delivered once', () => {
  // Story: "[Wait complete]" reaches the parked worker exactly once per wait
  // Asked: 2026-12-23 · Source: S3 of the epic acceptance list
  // Catches: the same wait wake injected again after it was delivered or while it is still queued
  it('treats a wait wake as already delivered or queued by its wait id', () => {
    const state = newState();
    const wake = (waitId: string) => ({ inputProducerId: `agent-wait:${ waitId }`, waitId });
    expect(DeliveredSteerLedger.alreadyDeliveredOrQueued(state, 'agent_wait', wake('w1'), [])).toBe(false);

    const queued = steer('[Wait complete] job done', { ...wake('w1') });
    injectSteer(state, queued); // queued, pending
    expect(DeliveredSteerLedger.alreadyDeliveredOrQueued(state, 'agent_wait', wake('w1'), [])).toBe(true);

    markSteersInPrompt(state.messages, state);
    markSteerDelivered(queued, 'api_prompt'); // delivered
    expect(DeliveredSteerLedger.alreadyDeliveredOrQueued(state, 'agent_wait', wake('w1'), [])).toBe(true);
    // A different wait is a different wake.
    expect(DeliveredSteerLedger.alreadyDeliveredOrQueued(state, 'agent_wait', wake('w2'), [])).toBe(false);
  });

  // Catches: dedupe by completion key blocking a resumed task's second, genuine completion
  it('never treats a repeat completion as already delivered', () => {
    const state = newState();
    const done = steer('task finished', { parentInputWait: [{ kind: 'completion', inputId: 'completion:job:0' }] });
    injectSteer(state, done);
    markSteersInPrompt(state.messages, state);
    markSteerDelivered(done, 'api_prompt');
    expect(DeliveredSteerLedger.alreadyDeliveredOrQueued(state, 'completion', {}, ['completion:job:0'])).toBe(false);
  });
});

describe('the ledger sorts input ids one by one', () => {
  // Story: A manager message that arrives with an already-delivered one is still delivered
  // Asked: 2026-12-23 · Source: S1 / review fix R1
  // Catches: one delivered id hiding a new id in the same steer, or an id-less input called a replay
  it('splits ids into fresh, delivered and queued and only calls it a replay when nothing is fresh', () => {
    const state = newState();
    state.messages.push(
      steer('first', { jobMessageIds: ['m1'], steerPromptIncludedAt: Date.now() }), // already in a prompt
      steer('queued', { jobMessageIds: ['m3'], steerPending: true }), // waiting for its turn
    );

    const split = DeliveredSteerLedger.splitParentInput(state, 'orchestrator', {}, ['m1', 'm2', 'm3']);
    expect(split.delivered).toEqual(['m1']);
    expect(split.queued).toEqual(['m3']);
    expect(split.fresh).toEqual(['m2']);
    expect(split.replay).toBe(false);
    expect(split.metadataWithoutDropped({ jobMessageIds: ['m1', 'm2', 'm3'] }).jobMessageIds).toEqual(['m2']);

    expect(DeliveredSteerLedger.splitParentInput(state, 'orchestrator', {}, ['m1']).replay).toBe(true);
    expect(DeliveredSteerLedger.splitParentInput(state, 'orchestrator', {}, []).replay).toBe(false); // no identity: never a replay
  });

  it('counts a steer as delivered only by its own id or when ALL its input ids are known', () => {
    const state = newState();
    state.messages.push(steer('first', { jobMessageIds: ['m1'], steerPromptIncludedAt: Date.now() }));
    const ledger = DeliveredSteerLedger.of(state);
    ledger.recordDelivered(state.messages);
    expect(ledger.wasDelivered(steer('mixed', { jobMessageIds: ['m1', 'm2'] }))).toBe(false);
    expect(ledger.wasDelivered(steer('copy', { jobMessageIds: ['m1'] }))).toBe(true);
    expect(ledger.wasDelivered(steer('anonymous'))).toBe(false);
  });
});
