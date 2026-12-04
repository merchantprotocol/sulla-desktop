// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCodexService } from '../../../languagemodels/CodexService';
import { getProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';
import { providerBridgeActivity } from '../../../../vault-broker/ProviderBridgeActivity';
import { LONG_TOOL_CEILING_MS } from '../../../services/RunLivenessClock';
import { SuspendAwareClockFactory } from '../../../services/SuspendAwareClock';
import type { CliStallEvidenceWriter } from '../../../services/CliStallEvidenceRecorder';
import type { AgentCliStallEvidence } from '../../../tools/agents/jobRegistry';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../languagemodels/ProviderExecutionTransport', () => ({
  getProviderExecutionTransport: vi.fn(), requireBrokeredContainerAuth: () => ({}), requireContainerToolConfig: () => ({}),
}));
// Container runs carry a runtime pod; VM runs have none and rely on the bridge lease's pod.
const runtimePod = vi.hoisted(() => ({ id: 'codex-watchdog-test-pod' as string | undefined }));
const VM_LEASE_POD = 'sulla-guest-codex-watchdog-lease';
vi.mock('../../../services/AgentContainerRuntimeRegistry', () => ({
  currentAgentContainerRuntime: () => runtimePod.id
    ? { podId: runtimePod.id, subject: 'test', jobId: 'test', deviceId: 'test', workspacePath: '/tmp' }
    : undefined,
}));
vi.mock('@pkg/backend/guestClis', () => ({ ensureGuestCli: vi.fn(async() => {}) }));
vi.mock('../../../languagemodels/codexExecutionAuth', () => ({
  resolveCodexExecutionAuth: vi.fn(async() => ({
    kind: 'container-broker-lease', environment: {}, codexConfigOverrides: [], podId: VM_LEASE_POD, dispose: () => {},
  })),
}));
vi.mock('../../../languagemodels/providerSessionStore', () => ({ providerSessionStore: { get: vi.fn(), set: vi.fn() } }));
vi.mock('../../../tools/agents/workerMessaging', () => ({ prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => prompt }));
vi.mock('../../../utils/steerChannel', () => ({ onSteer: () => () => {}, markSteerPending: vi.fn() }));
vi.mock('@pkg/main/firstRun/firstRunTrace', () => ({ firstRunTrace: vi.fn() }));

beforeEach(() => { runtimePod.id = 'codex-watchdog-test-pod'; vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-16T12:00:00Z')) });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() });

/** In-memory durable evidence store; `save` can be swapped to hang or fail like a wedged job store. */
class RecordingEvidenceWriter implements CliStallEvidenceWriter {
  readonly records: AgentCliStallEvidence[] = [];
  constructor(private readonly outcome: 'save' | 'hang' | 'fail' = 'save') {}
  save(_jobId: string, _taskIndex: number, evidence: AgentCliStallEvidence): Promise<void> {
    if (this.outcome === 'hang') return new Promise<void>(() => {});
    if (this.outcome === 'fail') return Promise.reject(new Error('synthetic job store failure'));
    this.records.push(evidence);
    return Promise.resolve();
  }
}

// Both time sources read the faked Date, so fake-timer advances are never mistaken for system sleep
// (whether or not the runner fakes process.hrtime).
const fakeTimeClocks = () => new SuspendAwareClockFactory({ wallTime: () => Date.now(), monotonicTime: () => Date.now() });

async function launch(runtime: 'container' | 'guest' = 'container', evidenceWriter = new RecordingEvidenceWriter()) {
  if (runtime === 'guest') runtimePod.id = undefined;
  const proc = Object.assign(new EventEmitter(), {
    stdin:    new PassThrough(),
    stdout:   new PassThrough(),
    stderr:   new PassThrough(),
    pid:      12345,
    signalCode: null,
    exitCode: null as number | null,
    kill:     vi.fn(() => true),
  });
  vi.mocked(getProviderExecutionTransport).mockReturnValue({
    runtime,
    context:   vi.fn(() => Promise.resolve({ runtime })),
    files:     { write: vi.fn(() => Promise.resolve({ path: '/tmp/test-instructions.md', dispose: vi.fn() })) },
    spawn:     vi.fn(() => proc),
    terminate: vi.fn(async() => {}),
  } as any);
  const service = createCodexService('gpt-6-luna', 'max', evidenceWriter, fakeTimeClocks()) as any;
  vi.spyOn(service, 'buildUserMessageContextPrefix').mockResolvedValue({ prefix: '', stableHash: '' });
  const abortController = new AbortController();
  let outcome: any;
  const activities: Array<{ message: string; reportingActivity?: string }> = [];
  const liveness = vi.fn();
  const finished = service.runCodex([
    { role: 'system', content: 'A synthetic watchdog test.' }, { role: 'user', content: 'Test only.' },
  ], { onActivity: (message: string, reportingActivity?: string) => activities.push({ message, reportingActivity }), onLiveness: liveness }, { conversationId: 'watchdog-test', signal: abortController.signal, state: { metadata: { modelDecisionTask: { jobId: 'evidence-job', taskIndex: 2, threadId: 'evidence-thread' } } } })
    .then((value: unknown) => { outcome = value }, (error: Error) => { outcome = error });
  await vi.advanceTimersByTimeAsync(0);
  proc.emit('spawn');
  return { proc, finished, outcome: () => outcome, activities, liveness, abortController, evidence: evidenceWriter.records };
}

describe('Codex quiet stream watchdog', () => {
  it('shows retry state but still stalls at three minutes with the last rate-limit reason', async() => {
    // risk: stalled Codex run hangs indefinitely while provider retry status or unrelated bridge activity masks silence
    // (Jonathon, 2026-11-24: provider retry status 429/503 never counts as liveness)
    const run = await launch();
    const bridgePodId = 'codex-watchdog-test-pod';
    providerBridgeActivity.mark(bridgePodId);
    const bridgeHeartbeat = setInterval(() => providerBridgeActivity.mark(bridgePodId), 30_000);
    try {
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 30_000);
      providerBridgeActivity.publishRetryStatus(bridgePodId, { status: 429, retryAfterSeconds: 9 });
      providerBridgeActivity.publishRetryStatus(bridgePodId, { status: 429, reason: 'request rate limit exceeded', retryAfterSeconds: 9 });
      providerBridgeActivity.publishRetryStatus(bridgePodId, { status: 503 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(providerBridgeActivity.lastActivityAt(bridgePodId)).toBe(Date.now());
      expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
      await vi.advanceTimersByTimeAsync(5_000);
      await run.finished;
      expect(run.activities).toContainEqual({ message: 'Codex is rate-limited, retrying', reportingActivity: 'status' });
      expect(run.activities).toContainEqual({ message: 'Codex is busy, retrying', reportingActivity: 'status' });
      expect(run.outcome()).toMatchObject({ kind: 'stall', retrySafe: true, unsafeToFallback: false });
      expect(run.outcome().message).toMatch(/^Codex stalled: no output for 3 minutes \(rate-limited by OpenAI: request rate limit exceeded\)/);
    } finally {
      clearInterval(bridgeHeartbeat);
    }
  });

  it('keeps stalling on schedule while the provider publishes 429/503 retries every minute', async() => {
    // risk: a long rate-limit window keeps the worker "retrying" forever and it neither retries nor fails.
    const run = await launch();
    const bridgePodId = 'codex-watchdog-test-pod';
    for (let minute = 1; minute < 3; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      providerBridgeActivity.publishRetryStatus(bridgePodId, { status: minute % 2 ? 429 : 503, retryAfterSeconds: 30 });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall', retrySafe: true });
  });

  it('terminates a silent process at three minutes and settles after teardown', async() => {
    // risk: Codex remains stuck beyond Jonathon's three-minute silence limit
    const run = await launch();
    await vi.advanceTimersByTimeAsync(3 * 60_000 - 1);
    expect(run.proc.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall', retrySafe: true, unsafeToFallback: false });
    expect(run.outcome().message).toContain('Codex stalled: no output for 3 minutes');
  });

  it('persists sanitized stall evidence before teardown and points the parent to the job task record', async() => {
    // risk: a Codex worker dies without evidence explaining whether the CLI, provider, memory or an in-flight tool stalled
    const run = await launch();
    for (let index = 0; index < 25; index++) run.proc.stdout.write(`${ JSON.stringify({ type: 'item.completed', item: { id: `reasoning-${ index }`, type: 'reasoning' } }) }\n`);
    run.proc.stderr.write('Authorization: Bearer synthetic-secret-do-not-persist');
    await vi.advanceTimersByTimeAsync(60_000);
    providerBridgeActivity.publishRetryStatus('codex-watchdog-test-pod', { status: 429 });
    await vi.advanceTimersByTimeAsync(60_000);
    providerBridgeActivity.publishRetryStatus('codex-watchdog-test-pod', { status: 503 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;

    expect(run.evidence).toHaveLength(1);
    const [record] = run.evidence;
    expect(record).toMatchObject({
      provider: 'codex', jobId: 'evidence-job', taskIndex: 2, threadId: 'evidence-thread',
      events: expect.arrayContaining([
        expect.objectContaining({ type: 'provider_retry_429' }),
        expect.objectContaining({ type: 'provider_retry_503' }),
        expect.objectContaining({ type: 'stderr_chunk' }),
      ]),
      toolsInFlight: [],
      child: { pid: 12345, providerPid: null, alive: true, exitCode: null, signal: null },
      lastProviderRetry: { status: 503, timestamp: expect.any(String) },
      promptLength: expect.any(Number), processRssBytes: expect.any(Number),
      appStartedAt: expect.any(String), recordedAt: expect.any(String),
    });
    expect(record.suspendMarks).toHaveProperty('lastSuspendAt');
    expect(record.suspendMarks).toHaveProperty('lastResumeAt');
    expect(record.events).toHaveLength(20);
    expect(record.events[record.events.length - 1].type).toBe('provider_retry_503');
    expect(record.stderrTail).not.toContain('synthetic-secret-do-not-persist');
    expect(record).toHaveProperty('cgroupMemory');
    expect(run.outcome().message).toContain('check_agent_jobs(jobId="evidence-job")');
    expect(run.outcome().message).toContain('tasks[2].cliStallEvidence');
  });

  it('still kills and settles a stalled run when the evidence write hangs, after a bounded wait', async() => {
    // risk: a wedged job store keeps the stalled CLI alive forever, so the turn never settles and never retries.
    const run = await launch('container', new RecordingEvidenceWriter('hang'));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(run.proc.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall', retrySafe: true });
    expect(run.outcome().message).not.toContain('check_agent_jobs');
  });

  it('kills a stalled run straight away when the evidence write fails, without pointing at missing evidence', async() => {
    // risk: an evidence failure blocks teardown, or the parent is sent to read evidence that was never saved.
    const run = await launch('container', new RecordingEvidenceWriter('fail'));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall' });
    expect(run.outcome().message).toContain('Codex stalled: no output for 3 minutes');
    expect(run.outcome().message).not.toContain('cliStallEvidence');
  });

  it('does not persist stall evidence after a normal CLI completion', async() => {
    // risk: normal successful turns are mislabeled or clutter job history with false stall evidence
    const run = await launch();
    run.proc.stdout.write(`${ JSON.stringify({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: 'finished normally' } }) }\n`);
    run.proc.stdout.write(`${ JSON.stringify({ type: 'turn.completed' }) }\n`);
    run.proc.exitCode = 0;
    run.proc.emit('close', 0, null);
    await run.finished;
    expect(run.evidence).toEqual([]);
  });

  it('resets the silence clock when stdout arrives at 2:59', async() => {
    // risk: real Codex output is ignored and an active model turn is killed
    const run = await launch();
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 59_000);
    run.proc.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning' } }) + '\n');
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 59_000);
    expect(run.proc.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall' });
    expect(run.outcome().message).toContain('Codex stalled: no output for 3 minutes');
  });

  // Jonathon (2026-11-24): an agent is stalled only when its WHOLE loop is idle.
  const emit = (run: Awaited<ReturnType<typeof launch>>, event: unknown) => run.proc.stdout.write(JSON.stringify(event) + '\n');

  it('does not kill a run that is silent in chat but keeps running long tool calls', async() => {
    // risk: a working agent is killed as "stalled" because it sent no chat message
    const run = await launch();
    for (let call = 0; call < 3; call++) {
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 30_000);
      emit(run, { type: 'item.started', item: { id: `cmd-${ call }`, type: 'command_execution', command: 'npm test' } });
      // A 10-minute command prints nothing until it ends: more than three times the silence limit.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(run.proc.kill).not.toHaveBeenCalled();
      emit(run, { type: 'item.completed', item: { id: `cmd-${ call }`, type: 'command_execution', command: 'npm test', exit_code: 0 } });
    }
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(run.proc.kill).not.toHaveBeenCalled();
    expect(run.liveness).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
  });

  it('does not kill a run blocked on a long-running tool, then reports it as a hung tool past the ceiling', async() => {
    // risk: a 40-minute build or test run is killed as a dead agent while it is still working
    const run = await launch();
    emit(run, { type: 'item.started', item: { id: 'build-1', type: 'command_execution', command: 'yarn build' } });
    await vi.advanceTimersByTimeAsync(LONG_TOOL_CEILING_MS - 60_000);
    expect(run.proc.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall' });
    expect(run.outcome().message).toContain('tool still running for 120m: command_execution');
    expect(run.outcome()).toMatchObject({ retrySafe: false, unsafeToFallback: true });
    expect(run.outcome().message).not.toContain('no output for 3 minutes');
    expect(run.evidence[0].toolsInFlight).toEqual([{ name: 'command_execution', startedAt: expect.any(String) }]);
  });

  it('does not stop a real 40-minute command while it is still running', async() => {
    // risk: a legitimate long build is stopped by the removed dead-run silence watcher.
    const run = await launch();
    emit(run, { type: 'item.started', item: { id: 'build-40m', type: 'command_execution', command: 'yarn build' } });
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(run.proc.kill).not.toHaveBeenCalled();

    run.abortController.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ name: 'AbortError' });
  });

  it('counts model output relayed by the provider bridge (reasoning) as activity', async() => {
    // risk: a long reasoning turn with no JSONL lines yet is killed mid-thought
    const run = await launch();
    const pod = 'codex-watchdog-test-pod';
    for (let minute = 0; minute < 8; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      providerBridgeActivity.markModelOutput(pod);
    }
    expect(run.proc.kill).not.toHaveBeenCalled();
    expect(run.liveness).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 30_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall' });
    expect(run.outcome().message).toContain('Codex stalled: no output for 3 minutes');
  });

  it('keeps a run waiting on the human alive past the tool ceiling', async() => {
    // risk: an agent waiting on an approval or question is killed as hung while the human decides
    const run = await launch();
    emit(run, { type: 'item.started', item: { id: 'ask-1', type: 'mcp_tool_call', tool: 'ask_user_question' } });
    await vi.advanceTimersByTimeAsync(LONG_TOOL_CEILING_MS + 60 * 60_000);
    expect(run.proc.kill).not.toHaveBeenCalled();
    emit(run, { type: 'item.completed', item: { id: 'ask-1', type: 'mcp_tool_call', tool: 'ask_user_question' } });
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 30_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
  });

  it('counts relayed model output for a VM run on a bridge lease, and shows its retry state', async() => {
    // risk: a VM Codex run reasoning past three minutes is killed because the stall clock reads no pod
    const run = await launch('guest');
    for (let minute = 0; minute < 8; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      providerBridgeActivity.markModelOutput(VM_LEASE_POD);
    }
    expect(run.proc.kill).not.toHaveBeenCalled();
    expect(run.liveness).toHaveBeenCalled();
    providerBridgeActivity.publishRetryStatus(VM_LEASE_POD, { status: 429, reason: 'request rate limit exceeded', retryAfterSeconds: 9 });
    expect(run.activities).toContainEqual({ message: 'Codex is rate-limited, retrying', reportingActivity: 'status' });
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 30_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall' });
    expect(run.outcome().message).toContain('Codex stalled: no output for 3 minutes (rate-limited by OpenAI: request rate limit exceeded)');
  });
});
