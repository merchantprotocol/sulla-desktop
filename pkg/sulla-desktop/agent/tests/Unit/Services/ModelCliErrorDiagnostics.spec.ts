// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { CliFaultError, isPermanentCliFailure } from '../../../languagemodels/cliFaultRecovery';
import { ModelCliErrorDiagnostics, type ModelCliId, type ModelCliProviderEvidence } from '../../../languagemodels/ModelCliErrorDiagnostics';
import { RateLimited, providerFailureFromHttp } from '../../../languagemodels/failures';
import { InfrastructureFailure } from '../../../languagemodels/providerRecovery';
import { parseCursorEvent } from '../../../languagemodels/CursorAgentService';
import { parseOpenCodeEvent } from '../../../languagemodels/OpenCodeService';
import { ProviderBridgeActivity } from '../../../../vault-broker/ProviderBridgeActivity';

const HOSTILE = 'Authorization: Bearer fixture-token\n[ModelCliError] forged private-prompt';
const PREFIX = '[ModelCliError] ';

class CapturedDiagnosticSink {
  readonly lines: string[] = [];

  write = (line: string): void => {
    this.lines.push(line);
  };
}

function harness() {
  const sink = new CapturedDiagnosticSink();
  const diagnostics = new ModelCliErrorDiagnostics(sink.write, () => 1_700_000_000_000, () => 'diagnostic-run-1');
  return {
    sink,
    diagnostics,
    records: () => sink.lines.map(line => {
      expect(line.startsWith(PREFIX)).toBe(true);
      return JSON.parse(line.slice(PREFIX.length));
    }),
  };
}

const expectedRecordKeys = [
  'attempt', 'cli', 'code', 'outcome', 'phase', 'reason', 'resetAfterSeconds', 'retryAfterSeconds', 'runId', 'status', 'timestamp',
].sort();

describe('ModelCliErrorDiagnostics synthetic CLI fixtures', () => {
  const fixtures: Array<{
    cli: ModelCliId;
    reason: string;
    bridge?: boolean;
    evidence: ModelCliProviderEvidence;
    errorEvent?: unknown;
  }> = [
    {
      cli: 'codex',
      reason: 'request_rate',
      bridge: true,
      evidence: { status: 429, code: 'rate_limit_exceeded', retryAfterSeconds: 11.2, resetAfterSeconds: 90 },
    },
    {
      cli: 'claude-code',
      reason: 'quota_usage',
      bridge: true,
      evidence: { status: 429, code: 'usage_limit_reached', retryAfterSeconds: 0, resetAfterSeconds: 3_600 },
    },
    {
      cli: 'cursor',
      reason: 'request_rate',
      evidence: { status: 429, code: 'rate_limit_error', retryAfterSeconds: 7, resetAfterSeconds: 20 },
      errorEvent: { type: 'error', message: HOSTILE, status: 429, code: 'rate_limit_error', retry_after_seconds: 7, reset_after_seconds: 20, headers: { authorization: 'Bearer fixture-token' }, prompt: HOSTILE },
    },
    {
      cli: 'opencode',
      reason: 'provider_busy',
      evidence: { status: 503, code: 'overloaded_error', retryAfterSeconds: 4, resetAfterSeconds: 40 },
      errorEvent: { type: 'error', error: { type: 'api_error', message: HOSTILE, data: { status: 503, code: 'overloaded_error', retryAfterSeconds: 4, resetAfterSeconds: 40, body: HOSTILE, headers: { authorization: 'Bearer fixture-token' } } } },
    },
  ];

  it.each(fixtures)('$cli distinguishes provider evidence and correlates one retry to recovery', async(fixture) => {
    // risk: provider retry causes are collapsed, duplicated, or hostile error payloads reach local logs
    const { sink, diagnostics, records } = harness();
    const bridgeRunId = fixture.bridge ? 'synthetic-turn-1' : undefined;
    const run = diagnostics.start(fixture.cli, bridgeRunId ? { __turnTiming: { runId: bridgeRunId } } : undefined);
    const bridge = fixture.bridge ? new ProviderBridgeActivity() : undefined;
    let unsubscribe = () => {};

    if (bridge) {
      unsubscribe = bridge.subscribeRetryDiagnosticEvidence('synthetic-pod', evidence => {
        run.observeBridgeProviderEvidence({
          status: evidence.status,
          code: evidence.diagnosticCode,
          retryAfterSeconds: evidence.retryAfterSeconds,
          resetAfterSeconds: evidence.resetAfterSeconds,
        }, evidence.runId);
      });
    }

    await expect(run.execute(async(state) => {
      state.beginAttempt(1);
      if (bridge) {
        bridge.publishRetryStatus('synthetic-pod', { status: fixture.evidence.status as 429 | 503 });
        bridge.publishRetryDiagnosticEvidence('synthetic-pod', {
          status: fixture.evidence.status as 429 | 503,
          diagnosticCode: fixture.evidence.code as any,
          retryAfterSeconds: fixture.evidence.retryAfterSeconds,
          resetAfterSeconds: fixture.evidence.resetAfterSeconds,
        }, bridgeRunId);
        // A second provider-status update is not a second CLI retry record.
        bridge.publishRetryStatus('synthetic-pod', { status: fixture.evidence.status as 429 | 503, reason: HOSTILE });
      } else if (fixture.cli === 'cursor') {
        const parsed = parseCursorEvent(fixture.errorEvent);
        state.observeProviderEvidence(parsed.failureEvidence!);
      } else {
        const parsed = parseOpenCodeEvent(fixture.errorEvent);
        state.observeProviderEvidence(parsed.failureEvidence!);
      }
      state.retry(new CliFaultError('transport', HOSTILE), 2);
      state.beginAttempt(2);
      return 'recovered';
    })).resolves.toBe('recovered');
    unsubscribe();

    const output = records();
    expect(output).toHaveLength(2);
    expect(output[0]).toMatchObject({
      timestamp: 1_700_000_000_000,
      cli: fixture.cli,
      runId: 'diagnostic-run-1',
      attempt: 1,
      phase: 'transport',
      outcome: 'retrying',
      reason: fixture.reason,
      status: fixture.evidence.status,
    });
    expect(output[1]).toMatchObject({ attempt: 2, phase: 'recovery', outcome: 'recovered', reason: fixture.reason });
    expect(Object.keys(output[0]).sort()).toEqual(expectedRecordKeys);
    expect(sink.lines.join('\n')).not.toContain('fixture-token');
    expect(sink.lines.join('\n')).not.toContain('private-prompt');
    expect(sink.lines.join('\n')).not.toContain('[ModelCliError] forged');
  });

  it('does not import bridge evidence from another run sharing the same pod', () => {
    // risk: a pod-wide 429 from a sibling run is falsely attributed to this CLI execution
    const { diagnostics, records } = harness();
    const run = diagnostics.start('codex', { __turnTiming: { runId: 'current-run' } });
    const bridge = new ProviderBridgeActivity();
    const unsubscribe = bridge.subscribeRetryDiagnosticEvidence('shared-pod', event => {
      run.observeBridgeProviderEvidence({
        status: event.status,
        code: event.diagnosticCode,
        retryAfterSeconds: event.retryAfterSeconds,
      }, event.runId);
    });

    bridge.publishRetryDiagnosticEvidence('shared-pod', { status: 429, diagnosticCode: 'rate_limit_error', retryAfterSeconds: 30 }, 'unrelated-run');
    run.beginAttempt(1);
    run.failed(new CliFaultError('process_exit', HOSTILE));
    unsubscribe();

    expect(records()).toMatchObject([{ phase: 'process_exit', outcome: 'failed', reason: 'unknown' }]);
    expect(records()[0]).not.toHaveProperty('status');
  });

  it('uses the bridge turn correlation when metadata differs and rejects sibling-run status', () => {
    // risk: a same-pod 429/503 is dropped for this run or attributed from a sibling run
    const { diagnostics, records } = harness();
    const state = { metadata: { runId: 'metadata-run' }, __turnTiming: { runId: 'bridge-turn-run' } };
    const run = diagnostics.start('codex', state);
    // Production Codex auth and the Claude guest bridge pass this exact callback to the request bridge.
    const requestRunId = run.bridgeCorrelation.getTimingContext().runId;
    const bridge = new ProviderBridgeActivity();
    const unsubscribe = bridge.subscribeRetryDiagnosticEvidence('shared-pod', event => {
      run.observeBridgeProviderEvidence({
        status: event.status,
        code: event.diagnosticCode,
        retryAfterSeconds: event.retryAfterSeconds,
      }, event.runId);
    });

    bridge.publishRetryDiagnosticEvidence('shared-pod', { status: 429, diagnosticCode: 'rate_limit_error', retryAfterSeconds: 12 }, requestRunId);
    run.retry(new CliFaultError('transport', HOSTILE), 2);
    run.beginAttempt(2);
    bridge.publishRetryDiagnosticEvidence('shared-pod', { status: 503, diagnosticCode: 'service_unavailable', retryAfterSeconds: 20 }, requestRunId);
    bridge.publishRetryDiagnosticEvidence('shared-pod', { status: 429, diagnosticCode: 'rate_limit_error', retryAfterSeconds: 30 }, 'sibling-run');
    run.retry(new CliFaultError('transport', HOSTILE), 3);
    run.beginAttempt(3);
    bridge.publishRetryDiagnosticEvidence('shared-pod', { status: 503, diagnosticCode: 'service_unavailable', retryAfterSeconds: 40 }, 'sibling-run');
    run.failed(new CliFaultError('process_exit', HOSTILE));
    unsubscribe();

    expect(requestRunId).toBe('bridge-turn-run');
    expect(records()).toMatchObject([
      { attempt: 1, outcome: 'retrying', reason: 'request_rate', status: 429, code: 'rate_limit_error', retryAfterSeconds: 12 },
      { attempt: 2, outcome: 'retrying', reason: 'provider_busy', status: 503, code: 'service_unavailable', retryAfterSeconds: 20 },
      { attempt: 3, outcome: 'failed', reason: 'unknown' },
    ]);
    expect(records()[2]).not.toHaveProperty('status');
  });

  it('shares a per-run bridge fallback when timing and metadata are absent', () => {
    // risk: a bridge lease without graph state gets no diagnostic correlation or accepts a sibling pod event
    const { diagnostics, records } = harness();
    const run = diagnostics.start('claude-code');
    const requestRunId = run.bridgeCorrelation.getTimingContext().runId;
    const bridge = new ProviderBridgeActivity();
    const unsubscribe = bridge.subscribeRetryDiagnosticEvidence('shared-pod', event => {
      run.observeBridgeProviderEvidence({ status: event.status, code: event.diagnosticCode }, event.runId);
    });

    bridge.publishRetryDiagnosticEvidence('shared-pod', { status: 503, diagnosticCode: 'service_unavailable' }, requestRunId);
    run.retry(new CliFaultError('transport', HOSTILE), 2);
    run.beginAttempt(2);
    bridge.publishRetryDiagnosticEvidence('shared-pod', { status: 429, diagnosticCode: 'rate_limit_error' }, 'another-run');
    run.failed(new CliFaultError('process_exit', HOSTILE));
    unsubscribe();

    expect(requestRunId).toBe(run.runId);
    expect(records()).toMatchObject([
      { attempt: 1, outcome: 'retrying', reason: 'provider_busy', status: 503, code: 'service_unavailable' },
      { attempt: 2, outcome: 'failed', reason: 'unknown' },
    ]);
    expect(records()[1]).not.toHaveProperty('status');
  });

  it('publishes only allowlisted bridge fields and refuses hostile codes', () => {
    // risk: provider bodies, credentials, or injected log lines are persisted as bridge diagnostics
    const { diagnostics, records, sink } = harness();
    const run = diagnostics.start('claude-code', { __turnTiming: { runId: 'current-run' } });
    const bridge = new ProviderBridgeActivity();
    let published: unknown;
    const unsubscribe = bridge.subscribeRetryDiagnosticEvidence('shared-pod', event => {
      published = event;
      run.observeBridgeProviderEvidence({
        status: event.status,
        code: event.diagnosticCode,
        retryAfterSeconds: event.retryAfterSeconds,
        resetAfterSeconds: event.resetAfterSeconds,
      }, event.runId);
    });

    bridge.publishRetryDiagnosticEvidence('shared-pod', {
      status: 429,
      diagnosticCode: HOSTILE as any,
      retryAfterSeconds: HOSTILE,
      resetAfterSeconds: 12,
      reason: HOSTILE,
      body: HOSTILE,
      headers: { authorization: 'Bearer fixture-token' },
    } as any, 'current-run');
    run.failed(new CliFaultError('transport', HOSTILE));
    unsubscribe();

    expect(published).toEqual({ status: 429, resetAfterSeconds: 12, runId: 'current-run' });
    expect(records()).toMatchObject([{ status: 429, outcome: 'failed', reason: 'unknown' }]);
    expect(records()[0]).not.toHaveProperty('code');
    expect(sink.lines.join('\n')).not.toContain('fixture-token');
    expect(sink.lines.join('\n')).not.toContain('private-prompt');
    const state = { metadata: { runId: 'metadata-run' }, __turnTiming: { runId: 'turn-run' } };
    expect(diagnostics.start('claude-code', state).bridgeCorrelation.getTimingContext().runId).toBe('turn-run');
    expect(diagnostics.start('claude-code', { metadata: { runId: 'metadata-only-run' } }).bridgeCorrelation.getTimingContext().runId)
      .toBe('metadata-only-run');
    expect(diagnostics.start('claude-code', { metadata: { runId: HOSTILE } }).bridgeCorrelation.getTimingContext().runId)
      .toBe('diagnostic-run-1');
  });

  it('keeps a bare HTTP 429 unknown without changing its retry policy', async() => {
    // risk: a bare 429 is mislabeled as request-rate when the provider has not identified the limit
    const { diagnostics, records, sink } = harness();
    const failure = providerFailureFromHttp('codex', 429, new Error(HOSTILE));
    expect(failure).toBeInstanceOf(RateLimited);
    expect((failure as RateLimited).retryable).toBe(true);
    expect(isPermanentCliFailure(failure)).toBe(true);

    const run = diagnostics.start('codex');
    await expect(run.execute(async() => { throw failure })).rejects.toBe(failure);
    expect(records()).toMatchObject([{ phase: 'provider', outcome: 'failed', reason: 'unknown', status: 429 }]);
    expect(sink.lines.join('\n')).not.toContain('fixture-token');
    expect(sink.lines.join('\n')).not.toContain('private-prompt');
  });

  it.each([
    ['spawn', new InfrastructureFailure(HOSTILE)],
    ['transport', new CliFaultError('transport', HOSTILE)],
    ['protocol', new CliFaultError('protocol', HOSTILE)],
    ['process_exit', new CliFaultError('process_exit', HOSTILE)],
  ] as const)('records %s without serializing the error text', async(phase, error) => {
    // risk: one of the supported failure phases is missing, or private stderr leaks into the diagnostic sink
    const { diagnostics, records, sink } = harness();
    const run = diagnostics.start('opencode');
    await expect(run.execute(async() => { throw error })).rejects.toBe(error);
    expect(records()).toMatchObject([{ cli: 'opencode', phase, outcome: 'failed', reason: 'unknown' }]);
    expect(sink.lines.join('\n')).not.toContain('fixture-token');
    expect(sink.lines.join('\n')).not.toContain('private-prompt');
  });

  it('keeps intentional Stop and unsafe recovery distinct', async() => {
    // risk: a deliberate stop looks like a provider failure, or unsafe replay is presented as retryable
    const stopped = harness();
    const abort = new Error(HOSTILE);
    abort.name = 'AbortError';
    await expect(stopped.diagnostics.start('claude-code').execute(async() => { throw abort })).rejects.toBe(abort);
    expect(stopped.records()).toMatchObject([{ phase: 'stop', outcome: 'stopped', reason: 'intentional_stop' }]);

    const unsafe = harness();
    const fault = new CliFaultError('transport', HOSTILE, undefined, false, true);
    await expect(unsafe.diagnostics.start('claude-code').execute(async() => { throw fault })).rejects.toBe(fault);
    expect(unsafe.records()).toMatchObject([{ phase: 'transport', outcome: 'stopped', reason: 'unsafe_recovery' }]);
    expect(unsafe.sink.lines.join('\n')).not.toContain('fixture-token');
    expect(unsafe.sink.lines.join('\n')).not.toContain('private-prompt');
  });
});
