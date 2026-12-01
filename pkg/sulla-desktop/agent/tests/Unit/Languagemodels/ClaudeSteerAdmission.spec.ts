// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

import type { ChatMessage } from '../../../languagemodels/BaseLanguageModel';
import { ClaudeSteerAdmission } from '../../../languagemodels/ClaudeSteerAdmission';
import { ClaudeToolEventTracker } from '../../../languagemodels/claudeToolEvents';
import { injectSteer, onSteer, pendingSteers, reofferPendingSteers, requeuePendingSteers } from '../../../utils/steerChannel';

/**
 * Mirrors the live Claude Code turn: a stdin writer subscribed to the thread's
 * steers, gated by ClaudeSteerAdmission, with tool starts re-offering steers
 * the gate held back (ClaudeCodeService wires the same three pieces).
 */
class LiveClaudeTurn {
  readonly stdin: string[] = [];
  failNextWrite = false;
  readonly tools = new ClaudeToolEventTracker({ onToolStarted: () => reofferPendingSteers(this.state) });
  private readonly admission = new ClaudeSteerAdmission(() => this.tools.pendingCount);
  private readonly unsubscribe: () => void;

  constructor(readonly state: { messages: ChatMessage[]; metadata: Record<string, any> }) {
    this.unsubscribe = onSteer(state, (message) => {
      if (!this.admission.admits(message)) return false;
      if (this.failNextWrite) {
        this.failNextWrite = false;
        return false;
      }
      this.stdin.push(String(message.content));
      this.admission.recordWritten(message);
      return true;
    });
  }

  end(): void { this.unsubscribe() }
}

function thread() {
  return { messages: [{ role: 'user', content: 'What is the status of the epic?' }] as ChatMessage[], metadata: {} };
}

function subAgentCompletion(): ChatMessage {
  return {
    role:     'user',
    content:  '[Sub-agent result helper-job-1] Worker finished',
    metadata: {
      source:          'sub_agent_completion',
      inputSource:     'system',
      parentInputWait: [{ kind: 'completion', threadId: 'parent-thread', inputId: 'completion:helper-job-1:0', queuedAtMs: 100, deferredAtMs: 200 }],
    },
  } as ChatMessage;
}

function decisionNotice(): ChatMessage {
  return {
    role:     'user',
    content:  '[Decision from Build · worker (decision d-1)] Worker blocker',
    metadata: { source: 'sub_agent_completion', inputSource: 'system' },
  } as ChatMessage;
}

describe('ClaudeSteerAdmission — system input never becomes a follow-up turn after the answer', () => {
  // risk: duplicate answer — a sub-agent decision written while Claude writes its final
  // answer makes Claude run a second model turn that re-summarizes the answer in the same reply.
  it('holds a sub-agent decision back while Claude is writing (no tool running)', () => {
    const state = thread();
    const turn = new LiveClaudeTurn(state);

    injectSteer(state, decisionNotice());

    expect(turn.stdin).toEqual([]);
    expect(pendingSteers(state)).toHaveLength(1);
    turn.end();
  });

  // risk: lost input — a held-back decision must still reach the model inside the turn when a tool runs.
  it('writes the held decision once the next tool starts, so Claude folds it in before answering', () => {
    const state = thread();
    const turn = new LiveClaudeTurn(state);
    injectSteer(state, decisionNotice());

    turn.tools.noteStart('toolu_1', 'Bash', { command: 'git status' });

    expect(turn.stdin).toHaveLength(1);
    expect(turn.stdin[0]).toContain('decision d-1');
    expect(pendingSteers(state)).toHaveLength(0);

    turn.tools.noteStart('toolu_2', 'Bash', { command: 'ls' });
    expect(turn.stdin).toHaveLength(1);
    turn.end();
  });

  // risk: lost input — when the turn ends without another tool, the decision stays pending
  // for the graph to deliver as its own model call instead of being dropped.
  it('leaves an unwritten decision pending for the graph after the answer', () => {
    const state = thread();
    const turn = new LiveClaudeTurn(state);
    injectSteer(state, decisionNotice());
    state.messages.push({ role: 'assistant', content: 'The epic is green.' } as ChatMessage);
    turn.end();

    expect(requeuePendingSteers(state)).toBe(1);
    expect(state.messages.at(-1)?.content).toContain('decision d-1');
  });

  it('writes a system input immediately while a tool is running', () => {
    const state = thread();
    const turn = new LiveClaudeTurn(state);
    turn.tools.noteStart('toolu_1', 'Bash', {});

    injectSteer(state, decisionNotice());

    expect(turn.stdin).toHaveLength(1);
    expect(pendingSteers(state)).toHaveLength(0);
    turn.end();
  });

  // risk: steering regression — a human "Send now" is a real follow-up and must reach Claude at once.
  it('writes a human Send-now steer immediately even when no tool is running', () => {
    const state = thread();
    const turn = new LiveClaudeTurn(state);

    injectSteer(state, { role: 'user', content: 'Also check the iOS build', metadata: { source: 'inject', inputSource: 'keyboard' } } as ChatMessage);

    expect(turn.stdin).toEqual(['Also check the iOS build']);
    expect(pendingSteers(state)).toHaveLength(0);
    turn.end();
  });

  // risk: duplicate delivery — a sub-agent completion stays pending after its stdin write until
  // the provider confirms the boundary; the next tool start must not write it to Claude again.
  it('writes a parent-input-wait completion exactly once across later tool starts', () => {
    const state = thread();
    const turn = new LiveClaudeTurn(state);
    turn.tools.noteStart('toolu_1', 'Bash', { command: 'git status' });

    injectSteer(state, subAgentCompletion());
    expect(turn.stdin).toHaveLength(1);
    expect(pendingSteers(state)).toHaveLength(1);

    turn.tools.noteStart('toolu_2', 'Bash', { command: 'ls' });
    turn.tools.noteStart('toolu_3', 'Read', { file_path: 'README.md' });

    expect(turn.stdin).toHaveLength(1);
    expect(turn.stdin[0]).toContain('helper-job-1');
    turn.end();
  });

  // risk: duplicate delivery — a completion held back while Claude writes is written once at the
  // first tool start, never again at later ones.
  it('writes a held completion once at the first tool start and not at the next', () => {
    const state = thread();
    const turn = new LiveClaudeTurn(state);
    injectSteer(state, subAgentCompletion());
    expect(turn.stdin).toEqual([]);

    turn.tools.noteStart('toolu_1', 'Bash', {});
    turn.tools.noteStart('toolu_2', 'Bash', {});

    expect(turn.stdin).toHaveLength(1);
    turn.end();
  });

  // risk: lost input — a steer whose stdin write failed was never delivered and must be retried.
  it('retries a steer whose stdin write failed at the next tool start', () => {
    const state = thread();
    const turn = new LiveClaudeTurn(state);
    turn.failNextWrite = true;
    turn.tools.noteStart('toolu_1', 'Bash', {});
    injectSteer(state, subAgentCompletion());
    expect(turn.stdin).toEqual([]);

    turn.tools.noteStart('toolu_2', 'Bash', {});

    expect(turn.stdin).toHaveLength(1);
    turn.end();
  });

  // risk: duplicate delivery — the same completion re-read as a copied message object
  // (same parent-input id) is still the input already written this turn.
  it('does not write a copy of an already-written completion again', () => {
    const admission = new ClaudeSteerAdmission(() => 1);
    const written = subAgentCompletion();
    admission.recordWritten(written);

    expect(admission.admits(written)).toBe(false);
    expect(admission.admits(structuredClone(written))).toBe(false);
    expect(admission.admits(decisionNotice())).toBe(true);
  });
});
