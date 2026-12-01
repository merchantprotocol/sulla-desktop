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

  // risk: UI accuracy — the primary-color preference takes precedence, with the active theme accent as its fallback.
  it('resolves the live primary setting before falling back to the theme accent', () => {
    expect(ComposerGlow.resolveColor('#6b57c9', 'var(--accent)')).toBe('#6b57c9');
    expect(ComposerGlow.resolveColor(null, 'var(--accent)')).toBe('var(--primary-color-override, var(--accent))');
    expect(ComposerGlow.resolveColor('  ', 'var(--accent)')).toBe('var(--primary-color-override, var(--accent))');
  });
});
