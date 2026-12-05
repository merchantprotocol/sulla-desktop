// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ComposerGlow } from '@pkg/pages/chat/components/composer/ComposerGlow';

describe('Capsule composer glow', () => {
  afterEach(() => vi.useRealTimers());

  // risk: availability — sub-agent work must keep the glow active while the primary agent is idle.
  it('follows root or working-agent run state, then clears activity when the run idles', () => {
    vi.useFakeTimers();
    const glow = new ComposerGlow();
    expect(ComposerGlow.isRunning(true, [])).toBe(true);
    expect(ComposerGlow.isRunning(false, [{ state: 'working' }])).toBe(true);

    glow.setActive(ComposerGlow.isRunning(false, [{ state: 'working' }]));
    glow.action();
    expect(glow.state.active).toBe(true);
    expect(glow.state.pulses.hit).toBe(true);

    glow.setActive(ComposerGlow.isRunning(false, [{ state: 'quiet' }, { state: 'done' }]));
    expect(glow.state.active).toBe(false);
    expect(glow.state.pulses.hit).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(glow.state.active).toBe(false);
    expect(glow.state.pulses.hit).toBe(false);
    glow.dispose();
  });

  // risk: live feedback — the halo breathes only during a visible active run, at the root or sub-agent pace.
  it('breathes only while a run is active and visible, faster for the root turn than for sub-agents alone', () => {
    const glow = new ComposerGlow();
    expect(glow.breathing).toBe(false);
    glow.setActive(true);
    expect(glow.breathing).toBe(true);
    glow.setPaused(true);
    expect(glow.breathing).toBe(false);
    glow.setPaused(false);
    expect(glow.breathing).toBe(true);
    glow.setActive(false);
    expect(glow.breathing).toBe(false);
    expect(ComposerGlow.breathDuration(true)).toBe('2.2s');
    expect(ComposerGlow.breathDuration(false)).toBe('3.8s');
    glow.dispose();
  });

  it('reports one 90-second yellow transition and clears it on the next safe activity', () => {
    // risk: diagnostics accuracy — the logged glow transition must match its existing visible state.
    vi.useFakeTimers();
    const transitions: Array<{ transition: string; source: string; activitySource: string; quietMs: number; lastActivityAt: number }> = [];
    const glow = new ComposerGlow(undefined, transition => transitions.push(transition));
    glow.setActive(true);
    const startedAt = Date.now();

    vi.advanceTimersByTime(90_000);
    expect(glow.state.stalled).toBe(true);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({ transition: 'entered', source: 'timer', activitySource: 'root_turn', quietMs: 90_000, lastActivityAt: startedAt });

    glow.toolStarted('call-1');
    expect(glow.state.stalled).toBe(false);
    expect(transitions).toHaveLength(2);
    expect(transitions[1]).toMatchObject({ transition: 'cleared', source: 'tool_start', activitySource: 'tool_start', quietMs: 0 });
    glow.dispose();
  });

  it('does not call a long running tool a yellow stall or let its stop create false activity', () => {
    // risk: diagnostics accuracy — a long in-flight tool is intentionally excluded from stall state.
    vi.useFakeTimers();
    const transitions: unknown[] = [];
    const glow = new ComposerGlow(undefined, transition => transitions.push(transition));
    glow.setActive(true);
    glow.toolStarted('call-long');
    vi.advanceTimersByTime(90_000);
    expect(glow.state.deep).toBe(true);
    expect(glow.state.stalled).toBe(false);
    expect(transitions).toEqual([]);
    glow.setActive(false);
    expect(transitions).toEqual([]);
    glow.dispose();
  });

  // risk: UI accuracy — the primary-color preference takes precedence, with the active theme accent as its fallback.
  it('resolves the live primary setting before falling back to the theme accent', () => {
    expect(ComposerGlow.resolveColor('#6b57c9', 'var(--accent)')).toBe('#6b57c9');
    expect(ComposerGlow.resolveColor(null, 'var(--accent)')).toBe('var(--primary-color-override, var(--accent))');
    expect(ComposerGlow.resolveColor('  ', 'var(--accent)')).toBe('var(--primary-color-override, var(--accent))');
  });
});
