// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCodexService } from '../../../languagemodels/CodexService';
import type { CliTranscriptLogger } from '../../../languagemodels/CliTranscriptRecorder';
import { getProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';
import { providerBridgeActivity } from '../../../../vault-broker/ProviderBridgeActivity';
import { LONG_TOOL_CEILING_MS } from '../../../services/RunLivenessClock';
import { SuspendAwareClockFactory } from '../../../services/SuspendAwareClock';
import type { CliStallEvidenceWriter } from '../../../services/CliStallEvidenceRecorder';
import type { AgentCliStallEvidence } from '../../../tools/agents/jobRegistry';
import type { ConversationEvent } from '../../../services/SullaLogger';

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
vi.mock('../../../languagemodels/providerSessionStore', () => ({ providerSessionStore: { get: vi.fn(), set: vi.fn(), updateDurable: vi.fn(async() => {}) } }));
vi.mock('../../../tools/agents/workerMessaging', () => ({ prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => ({ prompt, acknowledge: async() => undefined }) }));
vi.mock('../../../utils/steerChannel', () => ({ onSteer: () => () => {}, markSteerPending: vi.fn() }));
// CLI start admission (#3854) is covered by WakeAdmission specs; these turns run on an awake host.
vi.mock('@pkg/main/power/WakeAdmissionRuntime', () => ({ getWakeAdmission: () => ({
  readiness: () => ({ ready: true }),
  onHumanWakeEvidence: () => undefined,
  admitStart: (_request: unknown, start: (signal: AbortSignal) => unknown) => start(new AbortController().signal),
}) }));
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

class FixtureTranscriptLogger implements CliTranscriptLogger {
  readonly records: Array<{ conversationId: string; event: ConversationEvent }> = [];

  log(conversationId: string, event: ConversationEvent): boolean {
    this.records.push({ conversationId, event });
    return true;
  }
}

// Both time sources read the faked Date, so fake-timer advances are never mistaken for system sleep
// (whether or not the runner fakes process.hrtime).
const fakeTimeClocks = () => new SuspendAwareClockFactory({ wallTime: () => Date.now(), monotonicTime: () => Date.now() });

async function launch(runtime: 'container' | 'guest' = 'container', evidenceWriter = new RecordingEvidenceWriter(), transcriptLogger: CliTranscriptLogger = new FixtureTranscriptLogger()) {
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
  const service = createCodexService('gpt-6-luna', 'max', evidenceWriter, fakeTimeClocks(), transcriptLogger) as any;
  vi.spyOn(service, 'buildUserMessageContextPrefix').mockResolvedValue({ prefix: '', stableHash: '' });
  const abortController = new AbortController();
  let outcome: any;
  const activities: Array<{ message: string; reportingActivity?: string }> = [];
  const liveness = vi.fn();
  const tokens: string[] = [];
  const finished = service.runCodex([
    { role: 'system', content: 'A synthetic watchdog test.' }, { role: 'user', content: 'Test only.' },
  ], { onToken: (token: string) => tokens.push(token), onActivity: (message: string, reportingActivity?: string) => activities.push({ message, reportingActivity }), onLiveness: liveness }, { conversationId: 'watchdog-test', signal: abortController.signal, state: { metadata: { agentId: 'fixture-codex-agent', modelDecisionTask: { jobId: 'evidence-job', taskIndex: 2, threadId: 'evidence-thread' } } } })
    .then((value: unknown) => { outcome = value }, (error: Error) => { outcome = error });
  await vi.advanceTimersByTimeAsync(0);
  proc.emit('spawn');
  await vi.advanceTimersByTimeAsync(0);
  return { proc, finished, outcome: () => outcome, activities, tokens, liveness, abortController, evidence: evidenceWriter.records, transcriptLogger };
}

describe('Codex quiet stream watchdog', () => {
  it('delivers late output after quiet and rate-limit backoff exceed the old cutoff', async() => {
    // risk: a quiet but live Codex request is killed before the provider returns its delayed response
    const run = await launch();
    const bridgePodId = 'codex-watchdog-test-pod';

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    providerBridgeActivity.publishRetryStatus(bridgePodId, { status: 429, reason: 'request rate limit exceeded', retryAfterSeconds: 30 });
    await vi.advanceTimersByTimeAsync(60_000);
    providerBridgeActivity.publishRetryStatus(bridgePodId, { status: 503, retryAfterSeconds: 30 });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(run.proc.kill).not.toHaveBeenCalled();
    expect(run.activities).toContainEqual({ message: 'Codex is rate-limited, retrying', reportingActivity: 'status' });
    expect(run.activities).toContainEqual({ message: 'Codex is busy, retrying', reportingActivity: 'status' });

    emit(run, { type: 'item.completed', item: { id: 'late-message', type: 'agent_message', text: 'Late reply delivered' } });
    emit(run, { type: 'turn.completed' });
    run.proc.exitCode = 0;
    run.proc.emit('close', 0, null);
    await run.finished;

    expect(run.proc.kill).not.toHaveBeenCalled();
    expect(run.tokens).toContain('Late reply delivered');
  });

  it('keeps stalling on schedule while the provider publishes 429/503 retries every minute', async() => {
    // risk: a long rate-limit window keeps the worker "retrying" forever and it neither retries nor fails.
    const run = await launch();
    const bridgePodId = 'codex-watchdog-test-pod';
    for (let minute = 1; minute < 15; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      providerBridgeActivity.publishRetryStatus(bridgePodId, { status: minute % 2 ? 429 : 503, retryAfterSeconds: 30 });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall', retrySafe: true });
  });

  it('terminates a truly silent process at 15 minutes and settles after teardown', async() => {
    // risk: an actually silent Codex process is never bounded
    const run = await launch();
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(run.proc.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall', retrySafe: true, unsafeToFallback: false });
    expect(run.outcome().message).toContain('Codex stalled: no output for 15 minutes');
  });

  it('persists sanitized stall evidence before teardown and points the parent to the job task record', async() => {
    // risk: a Codex worker dies without evidence explaining whether the CLI, provider, memory or an in-flight tool stalled
    const run = await launch();
    for (let index = 0; index < 25; index++) run.proc.stdout.write(`${ JSON.stringify({ type: 'item.completed', item: { id: `reasoning-${ index }`, type: 'reasoning' } }) }\n`);
    run.proc.stderr.write('Authorization: Bearer synthetic-secret-do-not-persist');
    await vi.advanceTimersByTimeAsync(7 * 60_000);
    providerBridgeActivity.publishRetryStatus('codex-watchdog-test-pod', { status: 429 });
    await vi.advanceTimersByTimeAsync(7 * 60_000);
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
    await vi.advanceTimersByTimeAsync(15 * 60_000);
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
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall' });
    expect(run.outcome().message).toContain('Codex stalled: no output for 15 minutes');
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

  it('resets the silence clock when stdout arrives at 14:59', async() => {
    // risk: real Codex output is ignored and an active model turn is killed
    const run = await launch();
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    run.proc.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning' } }) + '\n');
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(run.proc.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall' });
    expect(run.outcome().message).toContain('Codex stalled: no output for 15 minutes');
  });

  // Jonathon (2026-11-24): an agent is stalled only when its WHOLE loop is idle.
  const emit = (run: Awaited<ReturnType<typeof launch>>, event: unknown) => run.proc.stdout.write(JSON.stringify(event) + '\n');

  it('builds the recorder without throwing, records the prompt, and preserves the Codex --json fixture turn', async() => {
    // risk: worker audit logs lose Codex prompts, reasoning, tool arguments/results, or terminal completion.
    const logger = new FixtureTranscriptLogger();
    const run = await launch('container', new RecordingEvidenceWriter(), logger);
    const sample = readFileSync(new URL('./fixtures/CodexTranscript-tool-turn.jsonl', import.meta.url), 'utf8').trim().split('\n');
    for (const line of sample) emit(run, JSON.parse(line));
    await vi.advanceTimersByTimeAsync(0);
    run.proc.stderr.write('synthetic Codex diagnostic');
    run.proc.exitCode = 0;
    run.proc.emit('close', 0, null);
    await run.finished;
    await vi.advanceTimersByTimeAsync(0);
    expect(run.outcome()).not.toBeInstanceOf(Error);

    const transcript = logger.records.map(record => record.event).filter(event => event.type === 'cli_event') as any[];
    const tool = transcript.find(event => event.direction === 'stdout' && event.event.type === 'item.completed' && event.event.item?.type === 'mcp_tool_call');
    const reasoning = transcript.find(event => event.direction === 'stdout' && event.event.item?.type === 'reasoning');
    const assistant = transcript.find(event => event.direction === 'stdout' && event.event.item?.type === 'agent_message');
    const prompt = transcript.find(event => event.direction === 'prompt');

    expect(run.outcome()).toMatchObject({ text: 'The fixture is complete.' });
    expect(prompt).toBeDefined();
    expect(transcript.map(event => event.direction)).toEqual([
      'prompt', 'stdout', 'stdout', 'stdout', 'stdout', 'stdout', 'stdout', 'stdout', 'stderr', 'exit',
    ]);
    expect(prompt).toMatchObject({
      provider: 'codex', job_id: 'evidence-job', task_index: 2, agent_id: 'fixture-codex-agent',
      event: { type: 'prompt', stdin: 'User: Test only.', prompt: 'User: Test only.', system_prompt: 'A synthetic watchdog test.' },
    });
    expect(tool.event.item).toMatchObject({ arguments: { query: 'synthetic fixture question' }, result: { matches: ['fixture result'] } });
    expect(reasoning.event.item.text).toBe('The tool returned one fixture result.');
    expect(assistant.event.item.text).toBe('The fixture is complete.');
    expect(transcript.find(event => event.event.type === 'turn.completed')?.event.type).toBe('turn.completed');
    expect(transcript.map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(transcript.find(event => event.event.type === 'thread.started')?.cli_session_id).toBe('codex-fixture-thread');
  });

  it('keeps Codex parsing and completion intact when transcript logging fails', async() => {
    // risk: a transcript sink failure masks a valid CLI reply or changes provider control flow.
    const log = vi.fn(() => { throw new Error('synthetic transcript write failure') });
    const failingLogger: CliTranscriptLogger = { log };
    const run = await launch('container', new RecordingEvidenceWriter(), failingLogger);
    emit(run, { type: 'thread.started', thread_id: 'codex-failing-log-thread' });
    emit(run, { type: 'item.completed', item: { id: 'message', type: 'agent_message', text: 'still parsed' } });
    emit(run, { type: 'turn.completed' });
    run.proc.exitCode = 0;
    run.proc.emit('close', 0, null);
    await run.finished;
    await vi.advanceTimersByTimeAsync(0);

    expect(run.outcome()).toMatchObject({ text: 'still parsed' });
    expect(run.tokens).toContain('still parsed');
    expect(log).toHaveBeenCalled();
  });

  it('records legacy Codex {id,msg} events while coalescing legacy message deltas', async() => {
    // risk: older Codex CLI output silently loses worker messages when it uses the retained legacy protocol.
    const logger = new FixtureTranscriptLogger();
    const run = await launch('container', new RecordingEvidenceWriter(), logger);
    emit(run, { id: 'session', msg: { type: 'session_configured', session_id: 'legacy-codex-thread' } });
    emit(run, { id: 'delta', msg: { type: 'agent_message_delta', delta: 'legacy final reply' } });
    emit(run, { id: 'message', msg: { type: 'agent_message', message: 'legacy final reply' } });
    emit(run, { id: 'complete', msg: { type: 'task_complete', last_agent_message: 'legacy final reply' } });
    run.proc.exitCode = 0;
    run.proc.emit('close', 0, null);
    await run.finished;
    await vi.advanceTimersByTimeAsync(0);

    const transcript = logger.records.map(record => record.event).filter(event => event.type === 'cli_event') as any[];
    expect(run.outcome()).toMatchObject({ text: 'legacy final reply' });
    expect(transcript.map(event => event.direction)).toEqual(['prompt', 'stdout', 'stdout', 'stdout', 'exit']);
    expect(transcript.some(event => event.event.msg?.type === 'agent_message_delta')).toBe(false);
    expect(transcript.find(event => event.event.msg?.type === 'session_configured')?.cli_session_id).toBe('legacy-codex-thread');
    expect(transcript.find(event => event.event.msg?.type === 'agent_message')?.event.msg.message).toBe('legacy final reply');
  });

  it('does not kill a run that is silent in chat but keeps running long tool calls', async() => {
    // risk: a working agent is killed as "stalled" because it sent no chat message
    const run = await launch();
    for (let call = 0; call < 3; call++) {
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 30_000);
      emit(run, { type: 'item.started', item: { id: `cmd-${ call }`, type: 'command_execution', command: 'npm test' } });
      // A 10-minute command prints nothing until it ends; this remains a legitimate active tool.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(run.proc.kill).not.toHaveBeenCalled();
      emit(run, { type: 'item.completed', item: { id: `cmd-${ call }`, type: 'command_execution', command: 'npm test', exit_code: 0 } });
    }
    await vi.advanceTimersByTimeAsync(14 * 60_000);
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
    expect(run.outcome().message).not.toContain('no output for 15 minutes');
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
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 30_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall' });
    expect(run.outcome().message).toContain('Codex stalled: no output for 15 minutes');
  });

  it('keeps a run waiting on the human alive past the tool ceiling', async() => {
    // risk: an agent waiting on an approval or question is killed as hung while the human decides
    const run = await launch();
    emit(run, { type: 'item.started', item: { id: 'ask-1', type: 'mcp_tool_call', tool: 'ask_user_question' } });
    await vi.advanceTimersByTimeAsync(LONG_TOOL_CEILING_MS + 60 * 60_000);
    expect(run.proc.kill).not.toHaveBeenCalled();
    emit(run, { type: 'item.completed', item: { id: 'ask-1', type: 'mcp_tool_call', tool: 'ask_user_question' } });
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 30_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
  });

  it('counts relayed model output for a VM run on a bridge lease, and shows its retry state', async() => {
    // risk: a VM Codex run's relayed reasoning is missed and the quiet-only deadline expires early
    const run = await launch('guest');
    for (let minute = 0; minute < 8; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      providerBridgeActivity.markModelOutput(VM_LEASE_POD);
    }
    expect(run.proc.kill).not.toHaveBeenCalled();
    expect(run.liveness).toHaveBeenCalled();
    providerBridgeActivity.publishRetryStatus(VM_LEASE_POD, { status: 429, reason: 'request rate limit exceeded', retryAfterSeconds: 9 });
    expect(run.activities).toContainEqual({ message: 'Codex is rate-limited, retrying', reportingActivity: 'status' });
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 30_000);
    expect(run.proc.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(5_000);
    await run.finished;
    expect(run.outcome()).toMatchObject({ kind: 'stall' });
    expect(run.outcome().message).toContain('Codex stalled: no output for 15 minutes (rate-limited by OpenAI: request rate limit exceeded)');
  });
});
