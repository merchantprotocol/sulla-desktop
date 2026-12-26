// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CodexCumulativeDelta } from '../app/Services/ProviderUsage/CodexCumulativeDelta';

export interface CodexUsage {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens?: number;
  reasoning_output_tokens?: number;
}

interface CodexUsageCheckpointStore {
  updateDurable(key: string, update: (previous: string | undefined) => string | undefined): Promise<void>;
}

/** Converts Codex thread totals into additive usage before any accounting sink sees them. */
export class CodexUsageAccounting {
  constructor(
    private readonly checkpoints: CodexUsageCheckpointStore,
    private readonly deltas: CodexCumulativeDelta = new CodexCumulativeDelta(),
  ) {}

  snapshot(value: unknown): CodexUsage | undefined {
    const raw = this.object(value);
    const input = this.count(raw?.input_tokens);
    const output = this.count(raw?.output_tokens);
    if (input === undefined || output === undefined || !Number.isSafeInteger(input + output)) return undefined;
    const cached = this.count(raw?.cached_input_tokens ?? this.object(raw?.input_tokens_details)?.cached_tokens);
    const reasoning = this.count(raw?.reasoning_output_tokens ?? this.object(raw?.output_tokens_details)?.reasoning_tokens);
    return {
      input_tokens: input,
      output_tokens: output,
      cached_input_tokens: cached !== undefined && cached <= input ? cached : undefined,
      reasoning_output_tokens: reasoning !== undefined && reasoning <= output ? reasoning : undefined,
    };
  }

  async consume(conversationId: string, sessionId: string | undefined, resumed: boolean, total: CodexUsage | undefined): Promise<CodexUsage | undefined> {
    if (!sessionId || !/^[A-Za-z0-9_-]{1,160}$/.test(sessionId)) return undefined;
    const normalized = this.snapshot(total);
    // A default zero on a completion with no upstream usage cannot seed a
    // resumed thread: its next non-zero total might contain all prior turns.
    if (!normalized || normalized.input_tokens + normalized.output_tokens === 0) return undefined;
    const key = `codex_usage_checkpoint:${ conversationId }/${ sessionId }`;
    let delta: CodexUsage | undefined;
    try {
      await this.checkpoints.updateDurable(key, (stored) => {
        const previous = this.parseStored(stored);
        if (!previous) {
          // On upgrade/expiry/corruption we have no trustworthy baseline.
          // Take a checkpoint and omit that sample rather than charge history.
          if (!resumed && stored === undefined) delta = normalized;
        } else {
          const step = this.deltas.delta(this.counters(previous), this.counters(normalized));
          // A zero delta is a replay of the same snapshot: keep the checkpoint.
          // A counter that went backwards is a reset (session resumed after a
          // restart): the current total is this turn's usage (shared rule).
          if (this.deltas.isEmpty(step)) return undefined;
          delta = {
            input_tokens: step.input,
            output_tokens: step.output,
            cached_input_tokens: normalized.cached_input_tokens === undefined
              || (!step.reset && previous.cached_input_tokens === undefined)
              ? undefined
              : step.cached,
            reasoning_output_tokens: step.reset
              ? normalized.reasoning_output_tokens
              : this.subsetDelta(normalized.reasoning_output_tokens, previous.reasoning_output_tokens, step.output),
          };
        }
        return JSON.stringify(normalized);
      });
      return delta;
    } catch {
      // A checkpoint must be durable before a sample can be counted. On
      // storage failure, omit uncertain telemetry; never fail the model turn.
      return undefined;
    }
  }

  combine(a: CodexUsage | undefined, b: CodexUsage | undefined): CodexUsage | undefined {
    if (!a || !b) return a ?? b;
    return {
      input_tokens:            a.input_tokens + b.input_tokens,
      output_tokens:           a.output_tokens + b.output_tokens,
      cached_input_tokens:     a.cached_input_tokens === undefined || b.cached_input_tokens === undefined
        ? undefined
        : a.cached_input_tokens + b.cached_input_tokens,
      reasoning_output_tokens: a.reasoning_output_tokens === undefined || b.reasoning_output_tokens === undefined
        ? undefined
        : a.reasoning_output_tokens + b.reasoning_output_tokens,
    };
  }

  private counters(usage: CodexUsage) {
    return { input: usage.input_tokens, cached: usage.cached_input_tokens ?? 0, cacheWrite: 0, output: usage.output_tokens };
  }

  private parseStored(stored: string | undefined): CodexUsage | undefined {
    if (stored === undefined) return undefined;
    try {
      return this.snapshot(JSON.parse(stored));
    } catch {
      return undefined;
    }
  }

  private subsetDelta(current: number | undefined, previous: number | undefined, parent: number): number | undefined {
    if (current === undefined || previous === undefined) return undefined;
    const delta = current - previous;
    return delta >= 0 && delta <= parent ? delta : undefined;
  }

  private count(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }

  private object(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  }
}
