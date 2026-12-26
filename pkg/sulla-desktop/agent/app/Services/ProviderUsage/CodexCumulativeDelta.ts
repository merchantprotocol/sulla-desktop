// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Codex `turn.completed.usage` counters; Codex reports them cumulatively per CLI session. */
export interface CodexCumulativeCounters {
  /** Input tokens INCLUDING cached input (Codex semantics). */
  input: number;
  cached: number;
  cacheWrite: number;
  /** Output tokens; reasoning tokens are already inside this number. */
  output: number;
}

export interface CodexCounterDelta extends CodexCumulativeCounters {
  /** True when the counter went backwards (session resumed after a restart). */
  reset: boolean;
}

/**
 * The one rule for turning Codex cumulative session totals into per-turn deltas.
 * Shared by the live path (CodexUsageAccounting), the session-cost extractor and
 * the ledger backfill so all three agree:
 * - no previous snapshot, or input/output went down (counter reset) -> delta = current;
 * - otherwise delta = current - previous, with cached clamped into [0, input delta].
 * A zero delta is a replay/duplicate; callers skip it.
 */
export class CodexCumulativeDelta {
  delta(previous: CodexCumulativeCounters | undefined, current: CodexCumulativeCounters): CodexCounterDelta {
    const reset = !previous || current.input < previous.input || current.output < previous.output;
    if (reset) {
      return { ...current, cached: Math.min(current.cached, current.input), reset: true };
    }
    const input = current.input - previous.input;
    const cached = current.cached >= previous.cached ? current.cached - previous.cached : current.cached;
    const cacheWrite = current.cacheWrite >= previous.cacheWrite ? current.cacheWrite - previous.cacheWrite : current.cacheWrite;
    return {
      input,
      cached: Math.max(0, Math.min(input, cached)),
      cacheWrite,
      output: current.output - previous.output,
      reset: false,
    };
  }

  isEmpty(delta: CodexCumulativeCounters): boolean {
    return delta.input + delta.cacheWrite + delta.output <= 0;
  }
}
