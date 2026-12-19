// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const workerPrompt = vi.hoisted(() => ({ acknowledge: vi.fn(async() => {}) }));
const steerHarness = vi.hoisted(() => ({
  listeners: [] as Array<(message: any) => boolean>,
  delivered: [] as Array<{ message: any; boundary?: string }>,
}));

import { CodexService } from '../../../languagemodels/CodexService';
import { getProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';
import { providerSessionStore } from '../../../languagemodels/providerSessionStore';
import { UsageRecorder } from '../../../languagemodels/UsageRecorder';
import { recordAgentThreadTokenUsage, recordCliUsage } from '../../../usage/providerUsage';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../languagemodels/ProviderExecutionTransport', () => ({
  getProviderExecutionTransport: vi.fn(),
  requireBrokeredContainerAuth: vi.fn(() => ({})),
  requireContainerToolConfig: vi.fn(() => ({})),
}));
vi.mock('../../../languagemodels/codexMcpConfig', () => ({
  bindCodexMcpSession: vi.fn(() => null),
  buildCodexMcpOverrides: vi.fn(() => []),
  CODEX_MCP_TOKEN_ENV: 'SULLA_TEST_TOKEN',
}));
vi.mock('../../../languagemodels/providerSessionStore', () => ({
  providerSessionStore: {
    get: vi.fn(async() => undefined), set: vi.fn(async() => {}), delete: vi.fn(async() => {}), updateDurable: vi.fn(async() => {}),
  },
}));
vi.mock('../../../usage/providerUsage', () => ({
  normalizeCodexLimitSnapshot: vi.fn(() => null),
  recordAgentThreadTokenUsage: vi.fn(async() => {}),
  recordCliLimitSnapshot: vi.fn(async() => {}),
  recordCliUsage: vi.fn(async() => {}),
}));
vi.mock('../../../services/AgentContainerRuntimeRegistry', () => ({ currentAgentContainerRuntime: vi.fn(() => undefined) }));
vi.mock('../../../tools/agents/workerMessaging', () => ({ prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => ({ prompt, acknowledge: workerPrompt.acknowledge }) }));
vi.mock('../../../utils/steerChannel', () => ({
  markSteerDelivered: (message: any, boundary?: string) => { steerHarness.delivered.push({ message, boundary }) },
  markSteerPending: vi.fn(),
  onSteer: vi.fn((_state: unknown, listener: (message: any) => boolean) => { steerHarness.listeners.push(listener); return () => {} }),
}));
// CLI start admission (#3854) is covered by WakeAdmission specs; these turns run on an awake host.
vi.mock('@pkg/main/power/WakeAdmissionRuntime', () => ({ getWakeAdmission: () => ({
  readiness: () => ({ ready: true }),
  onHumanWakeEvidence: () => undefined,
  admitStart: (_request: unknown, start: (signal: AbortSignal) => unknown) => start(new AbortController().signal),
}) }));
vi.mock('@pkg/main/MCPServerHost', () => ({ getMCPServerHost: vi.fn(() => ({})) }));
vi.mock('@pkg/main/firstRun/firstRunTrace', () => ({ firstRunTrace: vi.fn() }));

const context = {
  runId:       'run-1',
  convId:      'conv-1',
  threadId:    'thread-1',
  model:       'gpt-5.5',
  effort:      'medium',
  sessionMode: 'resume' as const,
};

const usageCheckpoints = new Map<string, string>();

class SyntheticCodexRunHarness {
  private nextProcess = 0;
  readonly processes = Array.from({ length: 8 }, () => Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, kill: vi.fn(() => true),
  }));
  readonly transport = {
    runtime: 'container',
    context: vi.fn(async() => ({ runtime: 'container' })),
    files: { write: vi.fn(async() => ({ path: '/tmp/test-instructions.md', dispose: vi.fn() })) },
    spawn: vi.fn(() => this.processes[this.nextProcess++]),
    terminate: vi.fn(async() => {}),
  };

  async run(service: any, input: {
    conversationId: string;
    threadId: string;
    runId: string;
    usage?: unknown;
    legacyEvents?: unknown[];
  }): Promise<any> {
    const processIndex = this.nextProcess;
    const result = service.runCodex([
      { role: 'system', content: 'Synthetic run instructions.' },
      { role: 'user', content: 'Run one synthetic turn.' },
    ], {}, {
      conversationId: input.conversationId,
      state: { metadata: { runId: input.runId, threadId: input.threadId } },
    });
    await vi.waitFor(() => expect(this.transport.spawn).toHaveBeenCalledTimes(processIndex + 1));

    const proc = this.processes[processIndex];
    proc.emit('spawn');
    if (input.legacyEvents) {
      for (const event of input.legacyEvents) proc.stdout.write(`${ JSON.stringify(event) }\n`);
    } else {
      proc.stdout.write(`${ JSON.stringify({ type: 'thread.started', thread_id: input.threadId }) }\n`);
      proc.stdout.write(`${ JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'synthetic reply' } }) }\n`);
      proc.stdout.write(`${ JSON.stringify({ type: 'turn.completed', usage: input.usage }) }\n`);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    proc.emit('exit', 0, null);
    proc.emit('close', 0, null);
    return result;
  }
}

beforeEach(() => {
  workerPrompt.acknowledge.mockClear();
  steerHarness.listeners.length = 0;
  steerHarness.delivered.length = 0;
  usageCheckpoints.clear();
  vi.mocked(providerSessionStore.updateDurable).mockReset().mockImplementation(async(key, update) => {
    const next = update(usageCheckpoints.get(key));
    if (next !== undefined) usageCheckpoints.set(key, next);
  });
  vi.mocked(recordAgentThreadTokenUsage).mockClear();
  vi.mocked(recordCliUsage).mockClear();
});

describe('Codex usage and transcript reseeding', () => {
  it('includes a live steer in the resumed model prompt and acknowledges it at turn.started, not stdin write', async() => {
    // risk: false delivery — a Codex resume that fails before its next model step must leave the parent message queued.
    const makeProcess = () => Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, kill: vi.fn(() => true),
    });
    const first = makeProcess();
    const resumed = makeProcess();
    const transport = {
      runtime: 'container', context: vi.fn(async() => ({ runtime: 'container' })),
      files: { write: vi.fn(async() => ({ path: '/tmp/test-instructions.md', dispose: vi.fn() })) },
      spawn: vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(resumed),
      terminate: vi.fn(async() => {}),
    };
    vi.mocked(getProviderExecutionTransport).mockReturnValue(transport as any);
    const service = new CodexService() as any;
    vi.spyOn(service, 'getSession').mockResolvedValueOnce(undefined).mockResolvedValue('thread-1');
    vi.spyOn(service, 'buildUserMessageContextPrefix').mockResolvedValue({ prefix: '', stableHash: '' });
    const state = { metadata: { isSubAgent: true, threadId: 'thread-1' }, messages: [] };
    const run = service.runCodex([
      { role: 'system', content: 'Synthetic run instructions.' },
      { role: 'user', content: 'Keep working.' },
    ], {}, { conversationId: 'conv-1', state });
    await vi.waitFor(() => expect(transport.spawn).toHaveBeenCalledTimes(1));
    first.emit('spawn');
    await vi.waitFor(() => expect(steerHarness.listeners).toHaveLength(1));
    first.stderr.write('SULLA_CODEX_PID=101\n');
    first.stdout.write(`${ JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }) }\n`);
    first.stdout.write(`${ JSON.stringify({ type: 'turn.started' }) }\n`);
    workerPrompt.acknowledge.mockClear();

    const steer = {
      role: 'user', content: '[Message from orchestrator] Change the second test path.',
      metadata: { steerPending: true, jobMessageId: 'job-message-1', jobMessageThreadId: 'thread-1', inputSource: 'system' },
    };
    expect(steerHarness.listeners.at(-1)?.(steer)).toBe(true);
    expect(steerHarness.delivered).toHaveLength(0);
    expect(transport.terminate).toHaveBeenCalled();

    first.emit('exit', 130, 'SIGINT');
    first.emit('close', 130, 'SIGINT');
    await vi.waitFor(() => expect(transport.spawn).toHaveBeenCalledTimes(2));
    expect(steerHarness.delivered).toHaveLength(0);

    resumed.emit('spawn');
    await vi.waitFor(() => expect(steerHarness.listeners).toHaveLength(2));
    expect(resumed.stdin.read()?.toString()).toContain('Change the second test path.');
    resumed.stderr.write('SULLA_CODEX_PID=102\n');
    resumed.stdout.write(`${ JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }) }\n`);
    expect(steerHarness.delivered).toHaveLength(0);
    resumed.stdout.write(`${ JSON.stringify({ type: 'turn.started' }) }\n`);
    await vi.waitFor(() => expect(steerHarness.delivered).toEqual([{ message: steer, boundary: 'codex_resume' }]));

    resumed.stdout.write(`${ JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }) }\n`);
    resumed.stdout.write(`${ JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) }\n`);
    await new Promise<void>(resolve => setImmediate(resolve));
    resumed.emit('exit', 0, null);
    resumed.emit('close', 0, null);
    await expect(run).resolves.toMatchObject({ text: 'done' });
  });

  it('correlates completion usage with the dispatcher runId in state metadata', async() => {
    // risk: E1 telemetry accuracy — uncorrelated usage cannot be joined to the turn timing record.
    const proc = Object.assign(new EventEmitter(), {
      stdin:    new PassThrough(),
      stdout:   new PassThrough(),
      stderr:   new PassThrough(),
      exitCode: null,
      kill:     vi.fn(() => true),
    });
    const transport = {
      runtime:   'container',
      context:   vi.fn(async() => ({ runtime: 'container' })),
      files:     { write: vi.fn(async() => ({ path: '/tmp/test-instructions.md', dispose: vi.fn() })) },
      spawn:     vi.fn(() => proc),
      terminate: vi.fn(async() => {}),
    };
    vi.mocked(getProviderExecutionTransport).mockReturnValue(transport as any);

    const service = new CodexService() as any;
    vi.spyOn(service, 'getSession').mockResolvedValue(undefined);
    vi.spyOn(service, 'buildUserMessageContextPrefix').mockResolvedValue({ prefix: '', stableHash: '' });
    const recorded: unknown[] = [];
    const recorder = new UsageRecorder(() => {});
    vi.spyOn(service.usageRecorder, 'recordCodex').mockImplementation((usage: unknown, usageContext: any) => {
      const sample = recorder.recordCodex(usage, usageContext);
      recorded.push(sample);
      return sample;
    });

    const result = service.runCodex([
      { role: 'system', content: 'Synthetic run instructions.' },
      { role: 'user', content: 'Run one synthetic turn.' },
    ], {}, { conversationId: 'conv-1', state: { metadata: { runId: 'run-1', threadId: 'thread-1' } } });
    await vi.waitFor(() => expect(transport.spawn).toHaveBeenCalledOnce());

    proc.emit('spawn');
    proc.stdout.write(`${ JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }) }\n`);
    proc.stdout.write(`${ JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) }\n`);
    proc.stdout.write(`${ JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 3 } }) }\n`);
    await new Promise<void>(resolve => setImmediate(resolve));
    proc.emit('exit', 0, null);
    proc.emit('close', 0, null);

    await expect(result).resolves.toMatchObject({ text: 'ok' });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      runId: 'run-1', convId: 'conv-1', threadId: 'thread-1', inputTokens: 12, outputTokens: 3,
    });
  });

  it('records billion-scale modern cumulative totals as deltas through both sinks across replay and restart', async() => {
    // risk: usage accuracy — charging cumulative totals repeatedly overcounts Codex tokens in the thread ledger and settings feed.
    const harness = new SyntheticCodexRunHarness();
    vi.mocked(getProviderExecutionTransport).mockReturnValue(harness.transport as any);
    const firstService = new CodexService() as any;
    vi.spyOn(firstService, 'getSession').mockResolvedValue(undefined);
    vi.spyOn(firstService, 'buildUserMessageContextPrefix').mockResolvedValue({ prefix: '', stableHash: '' });

    const baseline = {
      input_tokens: 2_000_000_000,
      input_tokens_details: { cached_tokens: 1_200_000_000 },
      output_tokens: 800_000_000,
      output_tokens_details: { reasoning_tokens: 300_000_000 },
    };
    const first = await harness.run(firstService, {
      conversationId: 'conv-billion', threadId: 'thread-billion', runId: 'run-new', usage: baseline,
    });
    expect(first).toMatchObject({ text: 'synthetic reply', usage: {
      input_tokens: 2_000_000_000, cached_input_tokens: 1_200_000_000,
      output_tokens: 800_000_000, reasoning_output_tokens: 300_000_000,
    } });
    expect(recordAgentThreadTokenUsage).toHaveBeenCalledTimes(1);
    expect(recordAgentThreadTokenUsage).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: 'codex', threadId: 'thread-billion', sessionMode: 'new',
      inputTokens: 2_000_000_000, cachedInputTokens: 1_200_000_000,
      outputTokens: 800_000_000, reasoningTokens: 300_000_000,
    }));
    expect(recordCliUsage).toHaveBeenCalledTimes(1);
    expect(recordCliUsage).toHaveBeenLastCalledWith('codex', expect.objectContaining({
      input_tokens: 2_000_000_000, cached_input_tokens: 1_200_000_000,
      output_tokens: 800_000_000, reasoning_output_tokens: 300_000_000,
    }));

    // A restarted service replays the same cumulative provider snapshot. The durable checkpoint must suppress it.
    const restartedService = new CodexService() as any;
    vi.spyOn(restartedService, 'getSession').mockResolvedValue('thread-billion');
    vi.spyOn(restartedService, 'buildUserMessageContextPrefix').mockResolvedValue({ prefix: '', stableHash: '' });
    const replay = await harness.run(restartedService, {
      conversationId: 'conv-billion', threadId: 'thread-billion', runId: 'run-replay', usage: baseline,
    });
    expect(replay.usage).toBeUndefined();
    expect(recordAgentThreadTokenUsage).toHaveBeenCalledTimes(1);
    expect(recordCliUsage).toHaveBeenCalledTimes(1);

    const nextSnapshot = {
      input_tokens: 2_000_004_096,
      input_tokens_details: { cached_tokens: 1_200_000_128 },
      output_tokens: 800_000_256,
      output_tokens_details: { reasoning_tokens: 300_000_064 },
    };
    const resumed = await harness.run(restartedService, {
      conversationId: 'conv-billion', threadId: 'thread-billion', runId: 'run-resume', usage: nextSnapshot,
    });
    expect(resumed.usage).toEqual({
      input_tokens: 4_096, cached_input_tokens: 128,
      output_tokens: 256, reasoning_output_tokens: 64,
    });
    expect(recordAgentThreadTokenUsage).toHaveBeenCalledTimes(2);
    expect(recordAgentThreadTokenUsage).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: 'codex', sessionMode: 'resume',
      inputTokens: 4_096, cachedInputTokens: 128, outputTokens: 256, reasoningTokens: 64,
    }));
    expect(recordCliUsage).toHaveBeenCalledTimes(2);
    expect(recordCliUsage).toHaveBeenLastCalledWith('codex', expect.objectContaining({
      input_tokens: 4_096, cached_input_tokens: 128, output_tokens: 256, reasoning_output_tokens: 64,
    }));
  });

  it('omits unknown resumed baselines and legacy per-turn usage without cumulative info', async() => {
    // risk: historical overcharge — resumed sessions without a durable baseline and legacy partial counters are not cumulative deltas.
    const harness = new SyntheticCodexRunHarness();
    vi.mocked(getProviderExecutionTransport).mockReturnValue(harness.transport as any);
    const service = new CodexService() as any;
    vi.spyOn(service, 'getSession').mockResolvedValue('thread-unknown-baseline');
    vi.spyOn(service, 'buildUserMessageContextPrefix').mockResolvedValue({ prefix: '', stableHash: '' });

    const unknownBaseline = await harness.run(service, {
      conversationId: 'conv-unknown-baseline', threadId: 'thread-unknown-baseline', runId: 'run-unknown',
      usage: { input_tokens: 1_800_000_000, output_tokens: 400_000_000 },
    });
    expect(unknownBaseline.usage).toBeUndefined();
    expect(recordAgentThreadTokenUsage).not.toHaveBeenCalled();
    expect(recordCliUsage).not.toHaveBeenCalled();

    const nextSnapshot = await harness.run(service, {
      conversationId: 'conv-unknown-baseline', threadId: 'thread-unknown-baseline', runId: 'run-after-checkpoint',
      usage: { input_tokens: 1_800_000_007, output_tokens: 400_000_003 },
    });
    expect(nextSnapshot.usage).toEqual({ input_tokens: 7, output_tokens: 3 });
    expect(recordAgentThreadTokenUsage).toHaveBeenCalledTimes(1);
    expect(recordAgentThreadTokenUsage).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionMode: 'resume', inputTokens: 7, outputTokens: 3,
    }));
    expect(recordCliUsage).toHaveBeenCalledTimes(1);
    expect(recordCliUsage).toHaveBeenLastCalledWith('codex', expect.objectContaining({ input_tokens: 7, output_tokens: 3 }));

    vi.mocked(recordAgentThreadTokenUsage).mockClear();
    vi.mocked(recordCliUsage).mockClear();
    const legacyService = new CodexService() as any;
    vi.spyOn(legacyService, 'getSession').mockResolvedValue(undefined);
    vi.spyOn(legacyService, 'buildUserMessageContextPrefix').mockResolvedValue({ prefix: '', stableHash: '' });
    await harness.run(legacyService, {
      conversationId: 'conv-legacy', threadId: 'thread-legacy', runId: 'run-legacy',
      legacyEvents: [
        { id: 1, msg: { type: 'session_configured', session_id: 'thread-legacy' } },
        { id: 2, msg: { type: 'token_count', info: { last_token_usage: { input_tokens: 900, output_tokens: 99 } } } },
        { id: 3, msg: { type: 'token_count' } },
        { id: 4, msg: { type: 'task_complete', last_agent_message: 'legacy synthetic reply' } },
      ],
    });
    expect(recordAgentThreadTokenUsage).not.toHaveBeenCalled();
    expect(recordCliUsage).not.toHaveBeenCalled();
  });

  it('maps Codex completion usage and Claude result usage while keeping turn order per session', () => {
    // risk: telemetry accuracy — wrong cache or reasoning counters make payload and cost analysis misleading.
    const recorder = new UsageRecorder(() => {});
    const turnCompleted = {
      type:  'turn.completed',
      usage: {
        input_tokens: 314,
        input_tokens_details: { cached_tokens: 29 },
        output_tokens: 81,
        output_tokens_details: { reasoning_tokens: 17 },
      },
    };

    const codex = recorder.recordCodex(turnCompleted.usage, context);
    const codexWithoutCache = recorder.recordCodex({ input_tokens: 3, output_tokens: 2 }, context);
    const claude = recorder.recordClaude({
      input_tokens:                410,
      cache_read_input_tokens:     120,
      cache_creation_input_tokens: 64,
      output_tokens:               37,
    }, { ...context, model: 'claude-sonnet-4' });

    expect(codex).toMatchObject({
      runId: 'run-1', convId: 'conv-1', threadId: 'thread-1', turnSeq: 1,
      inputTokens: 314, cachedInputTokens: 29, outputTokens: 81, reasoningTokens: 17,
      model: 'gpt-5.5', effort: 'medium', sessionMode: 'resume',
    });
    expect(codexWithoutCache.cachedInputTokens).toBeNull();
    expect(codexWithoutCache.turnSeq).toBe(2);
    expect(claude).toMatchObject({
      input: 410, cacheRead: 120, cacheCreation: 64, output: 37, turnSeq: 1,
      model: 'claude-sonnet-4', effort: 'medium', sessionMode: 'resume',
    });
  });

  it('trims only oversized reseed tool payloads and keeps byte counts and artifact references', () => {
    // risk: prompt evidence — oversized tool payloads bloat recovery seeds, but silently dropping the artifact pointer loses evidence.
    const service = Object.create(CodexService.prototype) as any;
    const result = `${ 'r'.repeat(17 * 1024) }\nArtifact: sulla-file://file-1?version=v3`;
    const input = { content: 'i'.repeat(17 * 1024), artifact: 'sulla-artifact://artifact-2' };
    const serialized = service.serializeFullTranscript([
      { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: result }] },
      { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo ok' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'ok' }] },
    ]);

    expect(serialized).toContain(`[truncated originalBytes=${ Buffer.byteLength(JSON.stringify(input), 'utf8') } reference=sulla-artifact://artifact-2]`);
    expect(serialized).toContain(`[truncated originalBytes=${ Buffer.byteLength(result, 'utf8') } reference=sulla-file://file-1?version=v3]`);
    expect(serialized).toContain(`[tool_use Bash {"command":"echo ok"}]`);
    expect(serialized).toContain('[tool_result] ok');
    expect(serialized).toContain(`${ JSON.stringify(input).slice(0, 8 * 1024) }\n[truncated originalBytes=${ Buffer.byteLength(JSON.stringify(input), 'utf8') }`);
    expect(serialized).toContain(`[tool_result] ${ result.slice(0, 8 * 1024) }\n[truncated originalBytes=${ Buffer.byteLength(result, 'utf8') }`);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThan(20 * 1024);

    const smallPayloads = service.serializeFullTranscript([
      { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo ok' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'ok' }] },
    ]);
    expect(smallPayloads).toBe('Assistant: [tool_use Bash {"command":"echo ok"}]\n\nUser: [tool_result] ok');
  });

  it('leaves the live resumed prompt payload untouched', () => {
    // risk: session integrity — trim policy is for fresh/recovery seeds only, never the live resumed turn.
    const service = Object.create(CodexService.prototype) as any;
    const result = 'x'.repeat(17 * 1024);
    const messages = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: result }] }];

    expect(service.extractLatestUserMessage(messages)).toBe(`User:\n${ result }`);
  });
});
