// SPDX-License-Identifier: GPL-2.0-or-later
// Token insights T1: the single rule that turns Codex cumulative session usage into per-turn deltas.
import { describe, expect, it } from 'vitest';

import { CodexCumulativeDelta } from '../../../app/Services/ProviderUsage/CodexCumulativeDelta';
import { CodexUsageAccounting } from '../../../languagemodels/CodexUsageAccounting';

const c = (input: number, cached: number, output: number, cacheWrite = 0) => ({ input, cached, cacheWrite, output });

describe('Codex cumulative usage becomes per-turn deltas', () => {
  const rule = new CodexCumulativeDelta();

  // Story: per-turn Codex tokens are deltas of the cumulative session usage
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T1
  // Catches: cumulative totals recorded as if they were one turn (huge overcount)
  it('subtracts the previous snapshot', () => {
    expect(rule.delta(c(1000, 800, 100), c(1500, 1200, 160))).toEqual({ input: 500, cached: 400, cacheWrite: 0, output: 60, reset: false });
  });

  // Story: a Codex session resumed after a restart (counter reset) still counts its first turn
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T1 + break-it charter
  // Catches: a reset producing a negative or zero delta, losing the turn
  it('uses the current value as the delta when the counter went down or there is no previous snapshot', () => {
    expect(rule.delta(c(1500, 1200, 160), c(300, 100, 40))).toMatchObject({ input: 300, cached: 100, output: 40, reset: true });
    expect(rule.delta(undefined, c(300, 100, 40))).toMatchObject({ input: 300, output: 40, reset: true });
  });

  // Story: duplicate usage events are not counted twice
  // Asked: 2026-12-23 · Source: token-insights break-it charter (duplicate usage events)
  // Catches: replaying the same snapshot adding usage again
  it('treats an identical snapshot as an empty delta', () => {
    const delta = rule.delta(c(500, 100, 50), c(500, 100, 50));
    expect(rule.isEmpty(delta)).toBe(true);
  });

  // Story: the live path and the backfill share one delta rule
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T1 (live and backfill agree)
  // Catches: the live accounting diverging from the shared rule (e.g. reset giving 0 instead of current)
  it('live accounting gives the same delta, including after a reset', async() => {
    const store = new Map<string, string>();
    const accounting = new CodexUsageAccounting({
      updateDurable: async(key: string, update: (previous: string | undefined) => string | undefined) => {
        const next = update(store.get(key));
        if (next !== undefined) store.set(key, next);
      },
    });
    const first = await accounting.consume('conv', 'sess1', false, { input_tokens: 1000, output_tokens: 100, cached_input_tokens: 800 });
    const second = await accounting.consume('conv', 'sess1', false, { input_tokens: 1500, output_tokens: 160, cached_input_tokens: 1200 });
    const afterRestart = await accounting.consume('conv', 'sess1', true, { input_tokens: 300, output_tokens: 40, cached_input_tokens: 100 });
    expect(first).toMatchObject({ input_tokens: 1000, output_tokens: 100 });
    expect(second).toMatchObject({ input_tokens: 500, output_tokens: 60, cached_input_tokens: 400 });
    expect(afterRestart).toMatchObject({ input_tokens: 300, output_tokens: 40 });
  });
});
