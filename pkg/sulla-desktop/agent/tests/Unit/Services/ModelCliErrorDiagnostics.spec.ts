// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: spawnMock }));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: spawnMock }));

vi.mock('electron', () => {
  const electron = { app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} };
  return { ...electron, default: electron };
});

import { InMemoryQuotaGateStore, ProviderQuotaGateHolder } from '../../../languagemodels/quota';

import { providerUsageProvider } from '../../../app/Providers/ProviderUsageServiceProvider';
import { redisClient } from '../../../database/RedisClient';
import { ClaudeCodeService } from '../../../languagemodels/ClaudeCodeService';
import { CodexService } from '../../../languagemodels/CodexService';
import { CursorAgentService } from '../../../languagemodels/CursorAgentService';
import { OpenCodeService } from '../../../languagemodels/OpenCodeService';
import type { ChatMessage, NormalizedResponse } from '../../../languagemodels/BaseLanguageModel';
import { CliExitEvidence } from '../../../languagemodels/CliExitEvidence';
import { CliFaultError, isPermanentCliFailure } from '../../../languagemodels/cliFaultRecovery';
import {
  ConversationLoggerModelCliLifecycleTraceWriter,
  ModelCliErrorDiagnostics,
  type ModelCliId,
  type ModelCliLifecycleTraceRecord,
  type ModelCliLifecycleTraceWriter,
  type ModelCliProviderEvidence,
} from '../../../languagemodels/ModelCliErrorDiagnostics';
import {
  withProviderExecutionTransport,
  type ProviderExecutionTransport,
  type ProviderFileTransport,
  type ProviderTransportContext,
} from '../../../languagemodels/ProviderExecutionTransport';
import { providerSessionStore } from '../../../languagemodels/providerSessionStore';
import { RateLimited, providerFailureFromHttp } from '../../../languagemodels/failures';
import { InfrastructureFailure } from '../../../languagemodels/providerRecovery';
import { parseCursorEvent } from '../../../languagemodels/CursorAgentService';
import { parseOpenCodeEvent } from '../../../languagemodels/OpenCodeService';
import { ProviderBridgeActivity } from '../../../../vault-broker/ProviderBridgeActivity';

// CLI start admission (#3854) is covered by WakeAdmission specs; these turns run on an awake host.
vi.mock('@pkg/main/power/WakeAdmissionRuntime', () => ({ getWakeAdmission: () => ({
  readiness: () => ({ ready: true }),
  onHumanWakeEvidence: () => undefined,
  admitStart: (_request: unknown, start: (signal: AbortSignal) => unknown) => start(new AbortController().signal),
}) }));

const HOSTILE = 'Authorization: Bearer fixture-token\n[ModelCliError] forged private-prompt';
const PREFIX = '[ModelCliError] ';

beforeEach(() => {
  ProviderQuotaGateHolder.reset();
  ProviderQuotaGateHolder.configure({ store: new InMemoryQuotaGateStore(), logger: { warn() {} } });
});

afterEach(() => {
  ProviderQuotaGateHolder.reset();
  spawnMock.mockReset();
});

class CapturedDiagnosticSink {
  readonly lines: string[] = [];

  write = (line: string): void => {
    this.lines.push(line);
  };
}

class CapturedLifecycleTraceWriter implements ModelCliLifecycleTraceWriter {
  readonly records: ModelCliLifecycleTraceRecord[] = [];

  record = (record: ModelCliLifecycleTraceRecord): void => {
    this.records.push(record);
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

interface SyntheticProcessPlan {
  exitCode: number;
  stdout?:  readonly string[];
  stderr?:  string;
}

/** Small event-driven process fixture: production adapters still own parsing, retries and settlement. */
class SyntheticCliProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  constructor(private readonly plan: SyntheticProcessPlan) {
    super();
    let openStreams = 2;
    const onStreamEnd = () => {
      openStreams--;
      if (openStreams !== 0) return;
      this.exitCode = this.plan.exitCode;
      this.emit('exit', this.plan.exitCode, null);
      this.emit('close', this.plan.exitCode, null);
    };
    this.stdout.once('end', onStreamEnd);
    this.stderr.once('end', onStreamEnd);
    queueMicrotask(() => {
      this.emit('spawn');
      for (const line of this.plan.stdout ?? []) this.stdout.write(`${ line }\n`);
      if (this.plan.stderr) this.stderr.write(this.plan.stderr);
      this.stdout.end();
      this.stderr.end();
    });
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed = true;
    this.signalCode = signal;
    return true;
  }

  unref(): this {
    return this;
  }
}

class SyntheticProcessSequence {
  readonly processes: SyntheticCliProcess[] = [];
  private nextIndex = 0;

  constructor(private readonly plans: readonly SyntheticProcessPlan[]) {}

  next = (): SyntheticCliProcess => {
    const plan = this.plans[this.nextIndex++];
    if (!plan) throw new Error('Synthetic CLI process plan was exhausted');
    const process = new SyntheticCliProcess(plan);
    this.processes.push(process);
    return process;
  };
}

class SyntheticProviderExecutionTransport implements ProviderExecutionTransport {
  readonly runtime = 'container' as const;
  readonly files: ProviderFileTransport = {
    write: async request => ({ path: `/synthetic/${ request.suggestedName }`, dispose: () => {} }),
  };

  constructor(private readonly processes: SyntheticProcessSequence) {}

  context(input: Parameters<ProviderExecutionTransport['context']>[0]): ProviderTransportContext {
    const opaqueConfigRef = `synthetic-${ input.provider }-config`;
    const baseUrl = input.provider === 'codex' ? 'https://fixture.invalid/v1' : 'https://fixture.invalid';
    const environment: Readonly<Record<string, string>> = input.provider === 'codex'
      ? { SULLA_PROVIDER_BRIDGE_TOKEN: 'synthetic-capability' }
      : { ANTHROPIC_API_KEY: 'synthetic-capability', ANTHROPIC_BASE_URL: baseUrl };
    return {
      runtime: 'container',
      provider: input.provider,
      conversationId: input.conversationId,
      auth: { kind: 'broker', opaqueConfigRef },
      session: {
        providerSessionId: input.providerSessionId,
        opaqueProviderConfigRef: opaqueConfigRef,
        providerConfig: {
          opaqueConfigRef,
          baseUrl,
          environment,
          ...(input.provider === 'codex' ? { codexConfigOverrides: ['model_provider="sulla"'] } : {}),
        },
      },
    };
  }

  spawn(_request: Parameters<ProviderExecutionTransport['spawn']>[0]): ReturnType<ProviderExecutionTransport['spawn']> {
    return this.processes.next() as unknown as ReturnType<ProviderExecutionTransport['spawn']>;
  }

  terminate(request: Parameters<ProviderExecutionTransport['terminate']>[0]): void {
    request.process.kill('SIGTERM');
  }
}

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

describe('public model CLI lifecycle diagnostics', () => {
  afterEach(() => vi.restoreAllMocks());

  it('routes only typed lifecycle metadata to the existing thread logger', () => {
    // risk: CLI lifecycle metadata bypasses the typed JSONL boundary or serializes request content
    const recordChatStallTrace = vi.fn();
    const writer = new ConversationLoggerModelCliLifecycleTraceWriter(() => ({ recordChatStallTrace }));
    const record: ModelCliLifecycleTraceRecord = {
      threadId: 'thread_9_stalltrace', runId: 'canonical-run-9', clientRunId: 'client-run-9',
      provider: 'codex', phase: 'process_exit', source: 'cli_output', status: 'completed', success: true,
      at: 1_700_000_000_000,
    };

    writer.record(record);

    expect(recordChatStallTrace).toHaveBeenCalledOnce();
    expect(recordChatStallTrace).toHaveBeenCalledWith({ ...record }, 'canonical-run-9');
    expect(JSON.stringify(recordChatStallTrace.mock.calls)).not.toContain('fixture-token');
    expect(JSON.stringify(recordChatStallTrace.mock.calls)).not.toContain('private-prompt');
  });

  it('does not substitute the diagnostic-only id when canonical run attribution is absent', () => {
    // risk: a generated diagnostic id is mistaken for the graph's canonical run id
    const traces = new CapturedLifecycleTraceWriter();
    const diagnostics = new ModelCliErrorDiagnostics(() => {}, () => 1_700_000_000_000, () => 'diagnostic-only-id', traces);
    const run = diagnostics.start('codex', { metadata: {
      conversationId: 'thread_10_stalltrace', clientRunId: 'client-run-10', isSubAgent: false,
    } });
    run.beginAttempt(1);
    run.processStarted();
    run.processExited('unknown');

    expect(traces.records).toHaveLength(2);
    expect(traces.records.every(record => record.threadId === 'thread_10_stalltrace')).toBe(true);
    expect(traces.records.every(record => record.clientRunId === 'client-run-10')).toBe(true);
    expect(traces.records.every(record => !Object.hasOwn(record, 'runId'))).toBe(true);
    expect(JSON.stringify(traces.records)).not.toContain('diagnostic-only-id');
  });

  it.each(['claude-code', 'codex', 'cursor', 'opencode'] as const)('%s records process retry and recovery from synthetic execution', async(cli) => {
    // risk: an adapter's public process loop can retry/recover without recording a safe correlated lifecycle, or persist prompt/stderr data
    const sink = new CapturedDiagnosticSink();
    const traces = new CapturedLifecycleTraceWriter();
    const diagnostics = new ModelCliErrorDiagnostics(sink.write, () => 1_700_000_000_000, () => `lifecycle-${ cli }`, traces);
    const failurePlan: SyntheticProcessPlan = cli === 'cursor'
      ? { exitCode: 1, stdout: [JSON.stringify({ type: 'error', status: 429, code: 'rate_limit_error', message: HOSTILE })] }
      : cli === 'opencode'
        ? { exitCode: 1, stdout: [JSON.stringify({ type: 'error', error: { message: HOSTILE, data: { status: 429, code: 'rate_limit_error' } } })] }
        : cli === 'claude-code'
          ? { exitCode: 1, stdout: [JSON.stringify({ type: 'system', subtype: 'init' })] }
          : { exitCode: 1, stdout: [JSON.stringify({ type: 'turn.started' })] };
    const successEvents = cli === 'claude-code'
      ? [
        JSON.stringify({ type: 'user', isReplay: true, message: { content: 'synthetic test request' } }),
        JSON.stringify({ type: 'result', result: 'Synthetic CLI reply' }),
      ]
      : cli === 'codex'
        ? [
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Synthetic CLI reply' } }),
          JSON.stringify({ type: 'turn.completed' }),
        ]
        : cli === 'cursor'
          ? [
            JSON.stringify({ type: 'assistant', timestamp_ms: 1, message: { content: [{ type: 'text', text: 'Synthetic CLI reply' }] } }),
            JSON.stringify({ type: 'result' }),
          ]
          : [
            JSON.stringify({ type: 'text', part: { text: 'Synthetic CLI reply' } }),
            JSON.stringify({ type: 'step_finish', part: { tokens: {} } }),
          ];
    const processes = new SyntheticProcessSequence([
      failurePlan,
      { exitCode: 0, stdout: successEvents },
    ]);
    const sessionCache = new Map<string, string>();

    // These adapters normally share Redis/session and usage services; use an
    // in-memory fixture so this lifecycle never reaches persistence, network, or credentials.
    vi.spyOn(providerSessionStore, 'get').mockImplementation(async key => sessionCache.get(key));
    vi.spyOn(providerSessionStore, 'set').mockImplementation(async(key, value) => { sessionCache.set(key, value) });
    vi.spyOn(providerSessionStore, 'delete').mockImplementation(async key => { sessionCache.delete(key) });
    vi.spyOn(redisClient, 'get').mockResolvedValue(null);
    vi.spyOn(redisClient, 'set').mockResolvedValue('OK');
    vi.spyOn(providerUsageProvider.usage, 'record').mockResolvedValue(undefined);
    vi.spyOn(providerUsageProvider.agentThreadUsage, 'record').mockResolvedValue(undefined);

    const messages: ChatMessage[] = [
      { role: 'system', content: 'Synthetic test system instructions' },
      { role: 'user', content: 'Synthetic test request' },
    ];
    const callbacks = { onToken: (_token: string) => {} };
    const state = { metadata: {
      conversationId: 'thread_7_stalltrace', threadId: 'thread_7_stalltrace', runId: 'canonical-run-7',
      clientRunId: 'client-run-7', isSubAgent: false,
    } } as any;
    const options = { conversationId: `synthetic-${ cli }`, state };
    let response: NormalizedResponse | null;

    if (cli === 'cursor' || cli === 'opencode') {
      spawnMock.mockImplementation(() => processes.next() as any);
      response = cli === 'cursor'
        ? await new CursorAgentService(diagnostics).chatStream(messages, callbacks, options)
        : await new OpenCodeService(diagnostics).chatStream(messages, callbacks, options);
    } else {
      const transport = new SyntheticProviderExecutionTransport(processes);
      if (cli === 'claude-code') {
        const service = new ClaudeCodeService(undefined, undefined, undefined, undefined, diagnostics);
        response = await withProviderExecutionTransport(transport, () => service.chatStream(messages, callbacks, options));
      } else {
        const service = new CodexService(undefined, undefined, undefined, undefined, diagnostics);
        response = await withProviderExecutionTransport(transport, () => service.chatStream(messages, callbacks, options));
      }
    }

    const records = sink.lines.map(line => {
      expect(line.startsWith(PREFIX)).toBe(true);
      return JSON.parse(line.slice(PREFIX.length));
    });
    expect(processes.processes).toHaveLength(2);
    expect(response?.content).toBe('Synthetic CLI reply');
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      cli,
      runId: `lifecycle-${ cli }`,
      attempt: 1,
      outcome: 'retrying',
    });
    expect(records[1]).toMatchObject({
      cli,
      runId: `lifecycle-${ cli }`,
      attempt: 2,
      phase: 'recovery',
      outcome: 'recovered',
    });
    if (cli === 'cursor' || cli === 'opencode') {
      expect(records[0]).toMatchObject({ reason: 'request_rate', status: 429, code: 'rate_limit_error' });
    } else {
      expect(records[0]).toMatchObject({ reason: 'unknown' });
      expect(records[0]).not.toHaveProperty('status');
    }
    expect(sink.lines.join('\n')).not.toContain('fixture-token');
    expect(sink.lines.join('\n')).not.toContain('private-prompt');
    expect(sink.lines.join('\n')).not.toContain('Synthetic test request');

    const usesRuntimeExec = cli === 'cursor' || cli === 'opencode';
    const startPhase = usesRuntimeExec ? 'runtime_exec_started' : 'process_started';
    const exitPhase = usesRuntimeExec ? 'runtime_exec_exit' : 'process_exit';
    expect(traces.records.map(record => record.phase)).toEqual([
      startPhase, 'model_activity', exitPhase, 'retrying',
      startPhase, 'model_activity', exitPhase,
    ]);
    expect(traces.records[0]).toMatchObject({
      threadId: 'thread_7_stalltrace', runId: 'canonical-run-7', clientRunId: 'client-run-7',
      provider: cli, phase: startPhase, source: usesRuntimeExec ? 'runtime_exec' : 'unknown', status: 'started',
    });
    expect(traces.records[1]).toMatchObject({ phase: 'model_activity', source: 'cli_output' });
    expect(traces.records[2]).toMatchObject({ phase: exitPhase, source: usesRuntimeExec ? 'runtime_exec' : 'unknown', status: 'failed', success: false });
    expect(traces.records[3]).toMatchObject({ phase: 'retrying', source: 'unknown' });
    expect(traces.records[6]).toMatchObject({ phase: exitPhase, source: usesRuntimeExec ? 'runtime_exec' : 'unknown', status: 'completed', success: true });
    expect(JSON.stringify(traces.records)).not.toContain('fixture-token');
    expect(JSON.stringify(traces.records)).not.toContain('private-prompt');
    expect(JSON.stringify(traces.records)).not.toContain('Synthetic test request');
    expect(traces.records.every(record => record.provider === cli)).toBe(true);
    expect(traces.records.some(record => String(record.phase) === 'cli_receipt' || String(record.phase) === 'provider_ack_unknown')).toBe(false);
    if (usesRuntimeExec) {
      expect(traces.records.some(record => record.phase === 'process_started' || record.phase === 'process_exit')).toBe(false);
    } else {
      expect(traces.records.some(record => record.phase === 'runtime_exec_started' || record.phase === 'runtime_exec_exit')).toBe(false);
    }
  });

  it.each(['cursor', 'opencode'] as const)('%s keeps remote exec failure separate from an observed provider start', async(cli) => {
    // risk: attribution — a failed local runtime exec transport must not be reported as a remote provider process start or exit.
    const traces = new CapturedLifecycleTraceWriter();
    const diagnostics = new ModelCliErrorDiagnostics(() => {}, () => 1_700_000_000_000, () => `remote-failure-${ cli }`, traces);
    const processes = new SyntheticProcessSequence([{ exitCode: 127, stderr: 'synthetic remote executable unavailable' }]);
    spawnMock.mockImplementation(() => processes.next() as any);
    vi.spyOn(providerSessionStore, 'get').mockResolvedValue(undefined);
    const messages: ChatMessage[] = [
      { role: 'system', content: 'Synthetic test system instructions' },
      { role: 'user', content: 'Synthetic test request' },
    ];
    const state = { metadata: {
      conversationId: 'thread_9_stalltrace', threadId: 'thread_9_stalltrace', runId: 'canonical-run-9',
      clientRunId: 'client-run-9', isSubAgent: false,
    } } as any;
    const service = cli === 'cursor' ? new CursorAgentService(diagnostics) : new OpenCodeService(diagnostics);

    await expect(service.chatStream(messages, { onToken: (_token: string) => {} }, { conversationId: `remote-failure-${ cli }`, state }))
      .rejects.toThrow(/CLI is not installed/);

    expect(processes.processes).toHaveLength(1);
    expect(traces.records.map(record => record.phase)).toEqual(['runtime_exec_started', 'runtime_exec_exit', 'turn_failed']);
    expect(traces.records[0]).toMatchObject({ provider: cli, source: 'runtime_exec', status: 'started' });
    expect(traces.records[1]).toMatchObject({ provider: cli, source: 'runtime_exec', status: 'failed', success: false });
    expect(traces.records.some(record => record.phase === 'process_started' || record.phase === 'process_exit'
      || String(record.phase) === 'cli_receipt' || String(record.phase) === 'provider_ack_unknown')).toBe(false);
    expect(JSON.stringify(traces.records)).not.toContain('synthetic remote executable unavailable');
  });

  it.each(['claude-code', 'codex', 'cursor', 'opencode'] as const)('%s preserves cancellation, retry/failure, timeout and unknown exit gaps', async(cli) => {
    // risk: a CLI stop or timeout is mislabeled as success, or an unsupported receipt/ack is inferred
    const traces = new CapturedLifecycleTraceWriter();
    const diagnostics = new ModelCliErrorDiagnostics(() => {}, () => 1_700_000_000_000, () => `outcome-${ cli }`, traces);
    const state = { metadata: {
      conversationId: 'thread_8_stalltrace', threadId: 'thread_8_stalltrace', runId: 'canonical-run-8',
      clientRunId: 'client-run-8', isSubAgent: false,
    } };
    const run = diagnostics.start(cli, state);
    const usesRuntimeExec = cli === 'cursor' || cli === 'opencode';
    const startPhase = usesRuntimeExec ? 'runtime_exec_started' : 'process_started';
    const exitPhase = usesRuntimeExec ? 'runtime_exec_exit' : 'process_exit';
    const startRun = () => usesRuntimeExec ? run.runtimeExecStarted() : run.processStarted();
    const exitRun = (outcome: 'completed' | 'failed' | 'cancelled' | 'timeout' | 'unknown') => usesRuntimeExec
      ? run.runtimeExecExited(outcome)
      : run.processExited(outcome);

    run.beginAttempt(1);
    startRun();
    run.activity();
    run.activity(); // same fixed clock: the sample must remain bounded
    exitRun('failed');
    run.retry(new CliFaultError('process_exit', HOSTILE), 2);

    run.beginAttempt(2);
    startRun();
    run.timeout();
    exitRun('timeout');

    run.beginAttempt(3);
    startRun();
    exitRun('cancelled');
    const abort = new Error(HOSTILE);
    abort.name = 'AbortError';
    run.failed(abort);

    run.beginAttempt(4);
    startRun();
    exitRun('unknown');

    expect(traces.records.map(record => record.phase)).toEqual([
      startPhase, 'model_activity', exitPhase, 'retrying',
      startPhase, 'timeout', exitPhase,
      startPhase, exitPhase, 'turn_stopped',
      startPhase, exitPhase,
    ]);
    expect(traces.records.filter(record => record.phase === startPhase).every(record => record.source === (usesRuntimeExec ? 'runtime_exec' : 'unknown'))).toBe(true);
    expect(traces.records.filter(record => record.phase === 'model_activity').every(record => record.source === 'cli_output')).toBe(true);
    expect(traces.records.filter(record => record.phase === 'retrying' || record.phase === 'timeout'
      || record.phase === exitPhase).every(record => record.source === (record.phase === exitPhase && usesRuntimeExec ? 'runtime_exec' : 'unknown'))).toBe(true);
    expect(traces.records.filter(record => record.phase === exitPhase).map(record => record.status))
      .toEqual(['failed', 'timeout', 'stopped', 'unknown']);
    expect(traces.records.filter(record => record.phase === exitPhase).map(record => record.success))
      .toEqual([false, false, undefined, undefined]);
    if (usesRuntimeExec) {
      expect(traces.records.some(record => record.phase === 'process_started' || record.phase === 'process_exit')).toBe(false);
    } else {
      expect(traces.records.some(record => record.phase === 'runtime_exec_started' || record.phase === 'runtime_exec_exit')).toBe(false);
    }
    expect(traces.records.every(record => record.provider === cli
      && record.threadId === 'thread_8_stalltrace' && record.runId === 'canonical-run-8')).toBe(true);
    expect(JSON.stringify(traces.records)).not.toContain('fixture-token');
    expect(JSON.stringify(traces.records)).not.toContain('private-prompt');
    expect(traces.records.some(record => String(record.phase) === 'cli_receipt' || String(record.phase) === 'provider_ack_unknown')).toBe(false);
  });
});

describe('failed CLI process exit evidence', () => {
  afterEach(() => vi.restoreAllMocks());

  function failedExitLine(exit: CliExitEvidence | undefined) {
    const h = harness();
    const run = h.diagnostics.start('claude-code');
    run.beginAttempt(1);
    run.processStarted();
    run.processExited('failed', exit);
    run.failed(new Error('synthetic exit 1'));
    return h.records();
  }

  // Story: When a model CLI process exits with an error, the existing [ModelCliError] line says the exit code and the last
  //        stderr lines, so a failure like "cannot be used with root/sudo privileges" is diagnosable from the log
  // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043 ("record the CLI exit code and last stderr lines through the existing logging path")
  // Catches: process_exit failures logging only reason=unknown with no exit code or stderr
  it('puts the exit code and stderr tail on the failure line', () => {
    const stderr = 'noise line\nmore noise\n--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons\n';
    const [record] = failedExitLine(CliExitEvidence.from(1, null, stderr));
    expect(record.outcome).toBe('failed');
    expect(record.exitCode).toBe(1);
    expect(record.stderrTail).toContain('cannot be used with root/sudo privileges');
  });

  // Story: Secrets in a CLI's stderr never reach the log line
  // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043 (secrets masked)
  // Catches: an OAuth token, bearer token or API key echoed in stderr being written to the thread log
  it('masks tokens, bearer values and api keys in the stderr tail', () => {
    const secrets = ['oat-synthetic-secret-1234567890', 'bearer-synthetic-value-9876', 'sk-synthetic0123456789'];
    const stderr = [
      `env CLAUDE_CODE_OAUTH_TOKEN=${ secrets[0] } failed`,
      `Authorization: Bearer ${ secrets[1] }`,
      `key ${ secrets[2] }`,
    ].join('\n');
    const line = JSON.stringify(failedExitLine(CliExitEvidence.from(1, null, stderr)));
    for (const secret of secrets) expect(line).not.toContain(secret);
    expect(line).toContain('CLAUDE_CODE_OAUTH_TOKEN');
  });

  // Story: The stderr tail is only the last three lines and stays short, so one noisy CLI cannot flood the log
  // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043 (last 3 stderr lines, ≤300 chars)
  // Catches: the whole stderr stream (or a huge line) being written to the log
  it('keeps only the last three lines within 300 characters', () => {
    const stderr = ['first-line', 'second-line', 'third-line', 'fourth-line', `fifth-${ 'x'.repeat(500) }`].join('\n');
    const [record] = failedExitLine(CliExitEvidence.from(1, null, stderr));
    expect(record.stderrTail).not.toContain('first-line');
    expect(record.stderrTail).not.toContain('second-line');
    expect(record.stderrTail.length).toBeLessThanOrEqual(300);
  });

  // Story: When a model CLI process is terminated by a signal, the failure line records the signal (not invalid text)
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md ("log exitCode, signal, and stderrTail")
  // Catches: signal kills (SIGKILL/SIGTERM) losing their signal field or allowing arbitrary text in signal
  it('records a valid POSIX signal and drops invalid signal strings', () => {
    const [killed] = failedExitLine(CliExitEvidence.from(null, 'SIGKILL', 'terminated by oom'));
    expect(killed.signal).toBe('SIGKILL');
    expect(killed).not.toHaveProperty('exitCode');
    expect(killed.stderrTail).toBe('terminated by oom');

    const [badSignal] = failedExitLine(CliExitEvidence.from(1, 'not-a-signal', 'boom'));
    expect(badSignal.exitCode).toBe(1);
    expect(badSignal).not.toHaveProperty('signal');
  });

  // Story: Exit evidence is reported once, on the failure it belongs to
  // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043 ("once")
  // Catches: a stale exit code from attempt 1 being repeated on the next line
  it('reports the exit evidence on one line only', () => {
    const h = harness();
    const run = h.diagnostics.start('claude-code');
    run.beginAttempt(1);
    run.processStarted();
    run.processExited('failed', CliExitEvidence.from(1, null, 'boom'));
    run.retry(new Error('synthetic'), 2);
    run.failed(new Error('synthetic again'));
    const records = h.records();
    expect(records.filter(r => r.exitCode === 1)).toHaveLength(1);
  });

  // Story: Starting a new CLI attempt clears any unconsumed exit evidence from an earlier attempt so attempt 1's exit
  //        code, signal, or stderr cannot leak onto attempt 2's diagnostic record
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043
  // Catches: ModelCliDiagnosticRun.beginAttempt() leaving lastExit populated across attempts
  it('clears attempt 1 exit evidence when beginAttempt starts attempt 2', () => {
    const h = harness();
    const run = h.diagnostics.start('claude-code');
    run.beginAttempt(1);
    run.processStarted();
    run.processExited('failed', CliExitEvidence.from(137, 'SIGKILL', 'attempt-1-oom-stderr'));

    run.beginAttempt(2);
    run.failed(new CliFaultError('transport', 'synthetic attempt 2 transport failure'));

    const [record] = h.records();
    expect(record).toMatchObject({ attempt: 2, phase: 'transport', outcome: 'failed' });
    expect(record).not.toHaveProperty('exitCode');
    expect(record).not.toHaveProperty('signal');
    expect(record).not.toHaveProperty('stderrTail');
  });

  // Story: A failing Claude Code CLI run attaches its real exit code and masked stderr tail to [ModelCliError] once
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md
  // Catches: ClaudeCodeService.close not wiring CliExitEvidence into ModelCliDiagnosticRun.processExited
  it('records exitCode and masked stderrTail once through ClaudeCodeService on process exit', async() => {
    const sink = new CapturedDiagnosticSink();
    const diagnostics = new ModelCliErrorDiagnostics(sink.write, () => 1_700_000_000_000, () => 'claude-exit-evidence');
    const secret = 'sk-synthetic9876543210';
    const processes = new SyntheticProcessSequence([
      {
        exitCode: 1,
        stderr: `line-1\nline-2\nkey ${ secret }\n--dangerously-skip-permissions cannot be used with root/sudo privileges\n`,
      },
      {
        exitCode: 0,
        stdout: [
          JSON.stringify({ type: 'user', isReplay: true, message: { content: 'synthetic test request' } }),
          JSON.stringify({ type: 'result', result: 'Recovered.' }),
        ],
      },
    ]);
    vi.spyOn(providerSessionStore, 'get').mockResolvedValue(undefined);
    vi.spyOn(providerSessionStore, 'set').mockResolvedValue(undefined);
    vi.spyOn(providerSessionStore, 'delete').mockResolvedValue(undefined);
    vi.spyOn(redisClient, 'get').mockResolvedValue(null);
    vi.spyOn(redisClient, 'set').mockResolvedValue('OK');
    vi.spyOn(providerUsageProvider.usage, 'record').mockResolvedValue(undefined);
    vi.spyOn(providerUsageProvider.agentThreadUsage, 'record').mockResolvedValue(undefined);

    const transport = new SyntheticProviderExecutionTransport(processes);
    const service = new ClaudeCodeService(undefined, undefined, undefined, undefined, diagnostics);
    const response = await withProviderExecutionTransport(transport, () => service.chatStream(
      [{ role: 'system', content: 'Synthetic system' }, { role: 'user', content: 'Synthetic test request' }],
      { onToken: () => {} },
      { conversationId: 'synthetic-claude-exit', state: { metadata: { conversationId: 'synthetic-claude-exit', threadId: 'synthetic-claude-exit' } } as any },
    ));

    expect(response?.content).toBe('Recovered.');
    const records = sink.lines.map(line => JSON.parse(line.slice(PREFIX.length)));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ cli: 'claude-code', outcome: 'retrying', exitCode: 1 });
    expect(records[0].stderrTail).toContain('cannot be used with root/sudo privileges');
    expect(records[0].stderrTail).not.toContain('line-1');
    expect(records[0].stderrTail).not.toContain(secret);
    expect(records[1]).toMatchObject({ cli: 'claude-code', outcome: 'recovered' });
    expect(records[1]).not.toHaveProperty('exitCode');
    expect(records[1]).not.toHaveProperty('stderrTail');
  });
});
