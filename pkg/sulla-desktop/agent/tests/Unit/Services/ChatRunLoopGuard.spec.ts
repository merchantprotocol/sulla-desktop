// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../../languagemodels/BaseLanguageModel';
import { ChatRunLoopGuard } from '../../../services/ChatRunLoopGuard';
import { SilentTurnLedger } from '../../../services/SilentTurnLedger';


function message(content: string, metadata: Record<string, unknown> = {}): ChatMessage {
  return { role: 'user', content, metadata } as ChatMessage;
}

function begin(
  guard: ChatRunLoopGuard,
  metadata: Record<string, any>,
  messages: ChatMessage[],
  options: { runId?: string; humanInput?: boolean; agentOriginated?: boolean; outputCount?: number; terminalTask?: { jobId: string; taskIndex: number } } = {},
) {
  return guard.beginRun({
    threadId: 'chat-loop-guard',
    metadata,
    messages,
    runId: options.runId ?? 'run-1',
    humanInput: options.humanInput ?? false,
    agentOriginated: options.agentOriginated ?? false,
    outputCount: options.outputCount ?? 0,
    terminalTask: options.terminalTask,
  });
}

function finishEmpty(
  guard: ChatRunLoopGuard,
  metadata: Record<string, any>,
  messages: ChatMessage[],
  run: ReturnType<typeof begin>,
) {
  expect(run.shouldStart).toBe(true);
  return guard.completeRun({
    threadId: 'chat-loop-guard', metadata, messages,
    ticket: run.ticket!, outputCount: run.ticket!.outputCountBefore, turnDone: true,
  });
}

describe('ChatRunLoopGuard', () => {
  // Story: Jonathon's agent gets one model turn per wake so a silent reply cannot spin on the same heartbeat, parent notice, peer message, or remote DM
  // Asked: 2026-12-10 · Source: Projects/sulla-desktop/ACCEPTANCE-silent-turn-loops.md
  // Catches: a completed silent turn being dispatched again without genuinely new input
  it.each([
    ['heartbeat', message('heartbeat beat')],
    ['parent notice', message('parent notice', { inputId: 'parent-input-1' })],
    ['peer message', message('peer message', { inboxMessageId: 'peer-input-1' })],
    ['remote DM', message('remote DM', { remoteA2a: { cloudMessageId: 'remote-input-1' } })],
  ])('does not run the same %s wake again after a silent reply', (_kind, wake) => {
    const metadata = {};
    const guard = new ChatRunLoopGuard();
    const messages = [wake];
    finishEmpty(guard, metadata, messages, begin(guard, metadata, messages));

    const replay = begin(guard, metadata, messages, { runId: 'replay' });

    expect(replay).toMatchObject({ shouldStart: false, alreadyAnswered: true });
  });

  // Story: Jonathon's agent retries an empty turn no more than twice, at least 30 seconds apart, then stops instead of consuming resources forever
  // Asked: 2026-12-10 · Source: Projects/sulla-desktop/ACCEPTANCE-silent-turn-loops.md
  // Catches: early retries, unlimited empty retries, or failure to persist the stopped state and one diagnostic
  it('backs off two empty retries, then durably stops with one chat-and-reason log', () => {
    let now = 1_000;
    const logs: string[] = [];
    const metadata: Record<string, any> = {};
    const guard = new ChatRunLoopGuard(new SilentTurnLedger(), () => now, line => logs.push(line));
    const messages = [message('wake without a stable id')];

    const first = begin(guard, metadata, messages, { runId: 'empty-1' });
    finishEmpty(guard, metadata, messages, first);
    now += ChatRunLoopGuard.RETRY_BACKOFF_MS - 1;
    expect(begin(guard, metadata, messages, { runId: 'too-soon' })).toMatchObject({ shouldStart: false, reason: 'retry-backoff' });

    now += 1;
    const second = begin(guard, metadata, messages, { runId: 'empty-2' });
    finishEmpty(guard, metadata, messages, second);
    now += ChatRunLoopGuard.RETRY_BACKOFF_MS;
    const third = begin(guard, metadata, messages, { runId: 'empty-3' });
    const stopped = finishEmpty(guard, metadata, messages, third);

    expect(stopped).toMatchObject({ stoppedNow: true, stopNoticeRequired: true, stopReason: 'repeated-empty-runs', stopRuns: 3 });
    expect(begin(guard, metadata, messages, { runId: 'after-stop' })).toMatchObject({ shouldStart: false, reason: 'guard-stopped' });
    expect(logs.filter(line => line.includes('[ChatRunLoopGuard] stopped chat=chat-loop-guard reason=repeated-empty-runs'))).toHaveLength(1);
  });

  // Story: Jonathon's agents consume a remote DM once and stop autonomous peer exchanges after 20 rounds unless a human intervenes
  // Asked: 2026-12-10 · Source: Projects/sulla-desktop/ACCEPTANCE-silent-turn-loops.md
  // Catches: duplicate remote-DM model runs or an unbounded agent-to-agent exchange
  it('deduplicates a remote DM and caps genuinely new peer rounds at 20', () => {
    const metadata: Record<string, any> = {};
    const guard = new ChatRunLoopGuard();
    const dm = [message('remote DM', { remoteA2a: { cloudMessageId: 'cloud-message-1' } })];
    const first = begin(guard, metadata, dm, { runId: 'dm-1', agentOriginated: true });
    expect(first.shouldStart).toBe(true);
    guard.completeRun({ threadId: 'chat-loop-guard', metadata, messages: dm, ticket: first.ticket!, outputCount: 1, turnDone: true });
    expect(begin(guard, metadata, dm, { runId: 'dm-replay', agentOriginated: true })).toMatchObject({ shouldStart: false, reason: 'already-delivered' });

    for (let round = 2; round <= ChatRunLoopGuard.AGENT_ROUND_CAP; round++) {
      const messages = [message(`peer round ${ round }`, { inboxMessageId: `peer-${ round }` })];
      const run = begin(guard, metadata, messages, { runId: `peer-run-${ round }`, agentOriginated: true, outputCount: round - 1 });
      expect(run.shouldStart).toBe(true);
      const completed = guard.completeRun({ threadId: 'chat-loop-guard', metadata, messages, ticket: run.ticket!, outputCount: round, turnDone: true });
      if (round === ChatRunLoopGuard.AGENT_ROUND_CAP) expect(completed).toMatchObject({ stoppedNow: true, stopReason: 'agent-round-cap' });
    }
    expect(begin(guard, metadata, [message('one more', { inboxMessageId: 'peer-21' })], { runId: 'peer-run-21', agentOriginated: true })).toMatchObject({ shouldStart: false, reason: 'guard-stopped' });
  });

  // Story: Jonathon's heartbeat still gets one model turn for every distinct beat while an unchanged redispatch stays silent
  // Asked: 2026-12-10 · Source: Projects/sulla-desktop/ACCEPTANCE-silent-turn-loops.md
  // Catches: fingerprint deduplication suppressing a later heartbeat just because its text matches
  it('runs identical heartbeat text once per newly appended beat', () => {
    const metadata: Record<string, any> = {};
    const guard = new ChatRunLoopGuard();
    const firstMessages = [message('Check progress')];
    const first = begin(guard, metadata, firstMessages, { outputCount: 0 });
    guard.completeRun({ threadId: 'chat-loop-guard', metadata, messages: firstMessages, ticket: first.ticket!, outputCount: 1, turnDone: true });
    expect(begin(guard, metadata, firstMessages, { runId: 'same-beat', outputCount: 1 }).shouldStart).toBe(false);

    const secondMessages = [...firstMessages, message('Check progress')];
    expect(begin(guard, metadata, secondMessages, { runId: 'new-beat', outputCount: 1 }).shouldStart).toBe(true);
  });

  // Story: Jonathon can replay the observed 3–5 second wrapper-only failure pattern without the agent starting another model turn
  // Asked: 2026-12-10 · Source: Projects/sulla-desktop/ACCEPTANCE-silent-turn-loops.md
  // Catches: the production '<AGENT_DONE></AGENT_DONE>' replay pattern spinning at a constant transcript count
  it('bounds repeated dispatch of the same wrapper-only turn at a constant message count', () => {
    let now = 0;
    const metadata: Record<string, any> = {};
    const guard = new ChatRunLoopGuard(new SilentTurnLedger(), () => now);
    const messages = [message('wake')];
    const first = begin(guard, metadata, messages, { runId: 'observed-0' });
    finishEmpty(guard, metadata, messages, first); // protocol-only output is not usable output
    let started = 1;

    for (let attempt = 1; attempt <= 20; attempt++) {
      now += attempt % 2 ? 3_000 : 5_000;
      const replay = begin(guard, metadata, messages, { runId: `observed-${ attempt }` });
      if (replay.shouldStart) started++;
    }

    expect(started).toBe(1);
  });

  // Story: Jonathon sees one stop note after the guard stops a chat, and his next message always resumes it
  // Asked: 2026-12-10 · Source: Projects/sulla-desktop/ACCEPTANCE-silent-turn-loops.md
  // Catches: duplicate stop notes or a stopped guard swallowing a human keyboard/voice/decision turn
  it('requests one stop note and lets a human message resume the stopped chat', () => {
    const metadata: Record<string, any> = { [ChatRunLoopGuard.METADATA_KEY]: {
      consecutiveEmptyRuns: 3, consecutiveAgentRounds: 0, stopped: true,
      stopReason: 'repeated-empty-runs', stopRuns: 3, stoppedAtMessageCount: 1,
      stopNoticePosted: false, stopGeneration: 1,
    } };
    const guard = new ChatRunLoopGuard();
    const automated = begin(guard, metadata, [message('wake')], { runId: 'stopped-auto' });
    expect(automated).toMatchObject({ shouldStart: false, stopNoticeRequired: true });
    guard.markStopNoticePosted('chat-loop-guard', metadata);
    expect(begin(guard, metadata, [message('wake')], { runId: 'stopped-auto-2' })).toMatchObject({ shouldStart: false, stopNoticeRequired: false });

    const human = begin(guard, metadata, [message('Please resume')], { runId: 'human-resume', humanInput: true });
    expect(human.shouldStart).toBe(true);
    expect(metadata[ChatRunLoopGuard.METADATA_KEY]).toMatchObject({ stopped: false, stopNoticePosted: false, consecutiveEmptyRuns: 0 });
  });

  // Story: Jonathon's returned delegated task never starts another automated model run even while its job row remains running
  // Asked: 2026-12-10 · Source: Projects/sulla-desktop/ACCEPTANCE-silent-turn-loops.md
  // Catches: returnedAt being ignored and a completed worker being restarted
  it('consumes a returned task input without a model run', () => {
    const metadata: Record<string, any> = {};
    const logs: string[] = [];
    const guard = new ChatRunLoopGuard(new SilentTurnLedger(), () => 1, line => logs.push(line));
    const decision = begin(guard, metadata, [message('delegated wake', { inputProducerId: 'agent-task:job-1:0:1' })], {
      terminalTask: { jobId: 'job-1', taskIndex: 0 },
    });

    expect(decision).toMatchObject({ shouldStart: false, reason: 'task-returned', alreadyAnswered: true });
    expect(logs).toContain('[ChatRunLoopGuard] skip chat=chat-loop-guard reason=task-returned job=job-1 task=0');
  });

  // Story: Jonathon's human keyboard, voice, or decision input always starts a model turn and clears a prior loop stop
  // Asked: 2026-12-10 · Source: Projects/sulla-desktop/ACCEPTANCE-silent-turn-loops.md
  // Catches: durable automated-input suppression blocking an explicit human request
  it.each(['keyboard', 'voice', 'decision'])('always starts a %s human input', kind => {
    const metadata: Record<string, any> = { [ChatRunLoopGuard.METADATA_KEY]: {
      consecutiveEmptyRuns: 3, consecutiveAgentRounds: 20, stopped: true,
      stopReason: 'repeated-empty-runs', stopNoticePosted: true, stopGeneration: 1,
    } };
    const guard = new ChatRunLoopGuard();

    expect(begin(guard, metadata, [message(`${ kind } input`)], { runId: `human-${ kind }`, humanInput: true }).shouldStart).toBe(true);
  });
});
