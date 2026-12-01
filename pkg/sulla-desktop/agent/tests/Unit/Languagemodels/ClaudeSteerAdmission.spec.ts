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
  readonly tools = new ClaudeToolEventTracker({ onToolStarted: () => reofferPendingSteers(this.state) });
  private readonly admission = new ClaudeSteerAdmission(() => this.tools.pendingCount);
  private readonly unsubscribe: () => void;

  constructor(readonly state: { messages: ChatMessage[]; metadata: Record<string, any> }) {
    this.unsubscribe = onSteer(state, (message) => {
      if (!this.admission.admits(message)) return false;
      this.stdin.push(String(message.content));
      return true;
    });
  }

  end(): void { this.unsubscribe() }
}

function thread() {
  return { messages: [{ role: 'user', content: 'What is the status of the epic?' }] as ChatMessage[], metadata: {} };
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
});
