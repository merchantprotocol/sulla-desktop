// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import type { TurnTimingProviderRequestSink } from '../services/TurnTiming';

export interface ProviderBridgeTimingContext {
  runId: string;
  turnTiming?: TurnTimingProviderRequestSink;
}

/** One run identity shared by diagnostic consumers and provider-bridge requests. */
export class ProviderBridgeRunCorrelation {
  private readonly fallbackRunId: string;

  constructor(
    private readonly state: unknown,
    fallbackRunId?: unknown,
    private readonly initialTurnTiming?: TurnTimingProviderRequestSink,
  ) {
    this.fallbackRunId = this.safeRunId(fallbackRunId) ?? randomUUID();
  }

  /** Resolve the same per-request identity the bridge will publish on its pod-wide event bus. */
  getTimingContext = (): ProviderBridgeTimingContext => {
    const state = this.state && typeof this.state === 'object'
      ? this.state as { metadata?: { runId?: unknown }; __turnTiming?: TurnTimingProviderRequestSink }
      : undefined;
    const currentTurnTiming = state?.__turnTiming;
    const currentTimingRunId = this.safeRunId(currentTurnTiming?.runId);
    const metadataRunId = this.safeRunId(state?.metadata?.runId);
    const initialTimingRunId = this.safeRunId(this.initialTurnTiming?.runId);
    const runId = currentTimingRunId ?? metadataRunId ?? initialTimingRunId ?? this.fallbackRunId;
    const turnTiming = currentTimingRunId === runId
      ? currentTurnTiming
      : !currentTurnTiming && initialTimingRunId === runId
        ? this.initialTurnTiming
        : undefined;

    return { runId, ...(turnTiming ? { turnTiming } : {}) };
  };

  matches(runId: unknown): boolean {
    const candidate = this.safeRunId(runId);
    return candidate !== undefined && candidate === this.getTimingContext().runId;
  }

  private safeRunId(value: unknown): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
  }
}
