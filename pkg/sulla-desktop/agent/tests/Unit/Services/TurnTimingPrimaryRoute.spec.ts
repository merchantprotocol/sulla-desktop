// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The primary "Sulla" route has no provider on the turn's agent config, so the
// dispatch-time TurnTiming label was provider='other', model=null even when the
// turn ran on Claude Code / claude-opus-5-5. The model call must correct it.
import { tmpdir } from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliPinnedModelId } from '../../../languagemodels/ModelTierResolver';
import { BaseNode } from '../../../nodes/BaseNode';
import { TurnTiming } from '../../../services/TurnTiming';
import { TurnTimingRouteLabel } from '../../../services/TurnTimingRouteLabel';

import type { BaseThreadState, NodeResult } from '../../../nodes/Graph';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

class RouteProbeNode extends BaseNode {
  constructor() { super('route-probe', 'Route probe') }
  execute(state: BaseThreadState): Promise<NodeResult<BaseThreadState>> { return Promise.resolve({ state, decision: { type: 'end' } } as any) }
}

class FixedClock {
  epochNow(): number { return 1_000 }
  now(): number { return 1_000 }
}

class RecordingPerfLog {
  readonly lines: string[] = [];
  log(line: string): void { this.lines.push(line) }
  record(): Record<string, any> { return JSON.parse(this.lines[0].replace(/^\[TurnTiming\] /, '')) }
}

/** Runs one streamed model call on a primary-route turn and returns the TurnTiming record. */
async function primaryRouteRecord(providerId: string, model: string): Promise<Record<string, any>> {
  const node = new RouteProbeNode();
  vi.spyOn(node as any, 'wsChatMessage').mockResolvedValue(undefined);
  const log = new RecordingPerfLog();
  // Same derivation BackendGraphWebSocketService uses when the agent config names no provider.
  const dispatchLabel = new TurnTimingRouteLabel(cliPinnedModelId).route('', undefined);
  const timing = new TurnTiming({ clock: new FixedClock(), perfLog: log, runId: 'run-1', surface: 'chat', provider: dispatchLabel.provider, model: dispatchLabel.model, threadId: 't' });
  const state = { metadata: { threadId: 't', agentId: 'sulla', options: {} }, messages: [] } as any;
  Object.defineProperty(state, '__turnTiming', { value: timing, configurable: true, enumerable: false });
  const provider = {
    getProviderId: () => providerId,
    getModel:      () => model,
    chatStream:    async() => ({ content: 'ok', metadata: {} }),
  };
  await (node as any).callLLMStreaming(state, [{ role: 'user', content: 'go' }], {}, {}, provider);
  timing.finish('ok');

  return log.record();
}

afterEach(() => { vi.restoreAllMocks() });

describe('TurnTiming labels for the primary Sulla route', () => {
  // risk: telemetry accuracy — a misattributed provider/model sends latency diagnosis down the wrong path.
  it('records the provider and model the turn actually ran on', async() => {
    const record = await primaryRouteRecord('claude-code', 'claude-opus-5-5');

    expect(record.provider).toBe('claude');
    expect(record.model).toBe('claude-opus-5-5');
  });

  // risk: telemetry accuracy — the CLI's own default model is unknown, not a fabricated id.
  it('labels the provider but leaves the model unknown when the CLI picks its own default', async() => {
    const record = await primaryRouteRecord('claude-code', 'claude-code');

    expect(record.provider).toBe('claude');
    expect(record.model).toBeNull();
  });
});
