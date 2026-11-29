// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
import { PlaybookController } from '../../../controllers/PlaybookController';
import { LONG_TOOL_CEILING_MS } from '../../../services/RunLivenessClock';
import { TurnToolActivity } from '../../../services/TurnToolActivity';

const MINUTE = 60_000;

/** A sub-agent whose graph runs until the test releases it; tool calls go through the same TurnToolActivity ToolExecutor uses. */
class ScriptedSubAgent {
  readonly state: { metadata: Record<string, unknown>; messages: unknown[] } = { metadata: {}, messages: [] };
  private release!: (value: string) => void;
  readonly outcome: Promise<{ value?: string; error?: Error }>;

  constructor(controller: PlaybookController, label: string, script: (agent: ScriptedSubAgent) => void = () => {}) {
    const run = (controller as any).raceWithSubAgentWatchdog(this.state, label, () => new Promise<string>(resolve => {
      this.release = resolve;
      script(this);
    })) as Promise<string>;
    this.outcome = run.then(value => ({ value }), error => ({ error }));
  }

  tool(): TurnToolActivity { return new TurnToolActivity(this.state.metadata) }

  finish(): void { this.state.metadata.lastActivityMs = Date.now(); this.release('done') }
}

describe('PlaybookController sub-agent watchdog liveness floor', () => {
  afterEach(() => vi.useRealTimers());

  it('never declares a no-check-in sub-agent truly stalled before ten minutes', async() => {
    // risk: orchestration liveness — three two-minute bumps must not kill a fresh worker at six minutes.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const controller = new PlaybookController({} as any);
    const state = { metadata: {} };
    const execution = (controller as any).raceWithSubAgentWatchdog(state, 'fresh worker', () => new Promise(() => undefined));
    let settled = false;
    void execution.finally(() => { settled = true; }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(settled).toBe(false);
  });

  it('C6: does not fail a sub-agent inside one 90-minute tool call', async() => {
    // risk: orchestration liveness — a silent build failed the sub-agent at ~14 min (bumps) and the 30-min cap killed it
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let build!: TurnToolActivity;
    const agent = new ScriptedSubAgent(new PlaybookController({} as any), 'builder', self => {
      build = self.tool();
      build.started('build-1', 'yarn build');
    });
    await vi.advanceTimersByTimeAsync(90 * MINUTE);
    build.finished('build-1');
    agent.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(await agent.outcome).toEqual({ value: 'done' });
  });

  it('C6: reports a sub-agent tool as hung only after it outlives the tool ceiling', async() => {
    // risk: orchestration liveness — a truly hung tool must still end the sub-agent, labelled as a hung tool
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const agent = new ScriptedSubAgent(new PlaybookController({} as any), 'hung builder', self => self.tool().started('build-1', 'yarn build'));
    let settled = false;
    void agent.outcome.then(() => { settled = true });
    await vi.advanceTimersByTimeAsync(LONG_TOOL_CEILING_MS);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    agent.finish(); // the watchdog only stops waiting; the run itself ends here
    await vi.advanceTimersByTimeAsync(0);
    const { error } = await agent.outcome;
    expect(error?.message).toMatch(/^"hung builder" tool still running for \d+m: yarn build, with no other activity$/);
  });

  it('still fails a sub-agent that is idle with no tool in flight', async() => {
    // risk: orchestration liveness — the tool hold must not keep a genuinely silent sub-agent alive
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const agent = new ScriptedSubAgent(new PlaybookController({} as any), 'idle worker');
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    agent.finish();
    await vi.advanceTimersByTimeAsync(0);
    const { error } = await agent.outcome;
    expect(error?.message).toBe('"idle worker" ignored 3 activity bumps — truly stalled');
  });
});
