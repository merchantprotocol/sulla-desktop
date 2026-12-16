// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AntigravityService } from '../../../languagemodels/AntigravityService';
import { withProviderExecutionTransport, type ProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';
import { agentContainerRuntimeRegistry } from '../../../services/AgentContainerRuntimeRegistry';

import { ensureGuestCli } from '@pkg/backend/guestClis';

import type { BaseThreadState } from '../../../nodes/Graph';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), getSession: vi.fn(), setSession: vi.fn(), deleteSession: vi.fn(), registerSession: vi.fn(), revoke: vi.fn(), acknowledgeWorkerPrompt: vi.fn(() => Promise.resolve()), mcpRunning: false }));

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../languagemodels/ModelCliStartAdmission', async(importOriginal) => ({
  ...await importOriginal<object>(),
  // Pass-through: the real admission needs the Electron power monitor and a 'spawn' event from the child.
  ModelCliStartAdmission: class {
    start(_signal: unknown, _priority: unknown, spawn: () => any, onSpawn: (p: any, t: number) => void = () => {}) {
      const child = spawn();
      onSpawn(child, Date.now());
      return Promise.resolve(child);
    }
  },
}));
vi.mock('@pkg/main/MCPServerHost', () => ({ getMCPServerHost: () => ({ running: mocks.mcpRunning, registerSession: mocks.registerSession }) }));
vi.mock('child_process', async(importOriginal) => ({ ...await importOriginal<object>(), spawn: mocks.spawn }));
vi.mock('@pkg/utils/logging', () => ({ default: new Proxy({}, { get: (_target, topic) => typeof topic === 'string' ? console : undefined }) }));
vi.mock('../../../languagemodels/providerSessionStore', () => ({
  providerSessionStore: { get: mocks.getSession, set: mocks.setSession, delete: mocks.deleteSession },
}));
vi.mock('../../../languagemodels/antigravityProfile', () => ({
  antigravityConversationKey: (threadId: string) => Promise.resolve(threadId),
}));
vi.mock('../../../tools/agents/workerMessaging', () => ({
  prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => Promise.resolve({ prompt, acknowledge: mocks.acknowledgeWorkerPrompt }),
}));
vi.mock('../../../usage/providerUsage', () => ({ recordCliUsage: () => Promise.resolve(), recordAgentThreadTokenUsage: () => Promise.resolve() }));
vi.mock('../../../database/models/MeterableUsageModel', () => ({ MeterableUsageModel: { accrue: () => Promise.resolve() } }));

const state = { metadata: { threadId: 'chat-1', wsChannel: 'sulla-desktop', desktopChatVisible: true } } as unknown as BaseThreadState;

const chatBinding = {
  podId:         'chat-container',
  subject:       'desktop-user',
  jobId:         'chat-chat-1',
  taskIndex:     0,
  threadId:      'chat-1',
  deviceId:      'desktop-device',
  workspacePath: '/workspace',
  desktopChat:   true as const,
};

function desktopChatTurn<T>(run: () => Promise<T>): Promise<T> {
  const unregister = agentContainerRuntimeRegistry.register(chatBinding);
  return agentContainerRuntimeRegistry.withRuntime(chatBinding, run).finally(unregister);
}

function queueProcess(events: object[], exitCode = 0) {
  const child = Object.assign(new EventEmitter(), {
    stdin:  new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const input: string[] = [];
  child.stdin.on('data', chunk => input.push(chunk.toString()));
  child.stdin.on('end', () => {
    child.stdout.end(events.map(event => JSON.stringify(event)).join('\n'));
    child.emit('close', exitCode);
  });
  mocks.spawn.mockReturnValueOnce(child);
  return input;
}

describe('Antigravity CLI turns', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.mcpRunning = false;
    mocks.setSession.mockResolvedValue(undefined);
    mocks.deleteSession.mockResolvedValue(undefined);
  });

  it('binds a fresh Sulla tool lease on resume and ignores historical tool updates', async() => {
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue('existing-session');
    mocks.registerSession.mockReturnValue({
      id: 'test-lease',
      url: 'http://sulla.test/mcp',
      header: 'Bearer test-lease',
      revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child);
    const requests: any[] = [];
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 'existing-session', update: event } });
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    child.stdin.on('data', chunk => {
      const request = JSON.parse(chunk.toString());
      requests.push(request);
      queueMicrotask(() => {
        if (request.method === 'initialize') emit({ id: 1, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
        if (request.method === 'session/load') {
          emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Historical message' } }));
          emit({ id: 2, result: { sessionId: 'existing-session' } });
        }
        if (request.method === 'session/prompt') {
          emit({ id: 50, method: 'session/request_permission', params: {
            sessionId: 'existing-session', toolCall: { name: 'run_command' },
            options: [{ kind: 'allow_once', optionId: 'native-permission' }],
          } });
          emit({ id: 51, method: 'session/request_permission', params: {
            sessionId: 'existing-session', toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'sulla-native' } },
            options: [{ kind: 'allow_once', optionId: 'lookup-permission' }],
          } });
          emit(update({ sessionUpdate: 'tool_call', toolCallId: 'lookup', status: 'in_progress', rawInput: { ToolName: 'check_agent_jobs' } }));
          emit(update({ sessionUpdate: 'tool_call_update', toolCallId: 'lookup', status: 'completed', rawInput: { ToolName: 'check_agent_jobs' }, rawOutput: 'found' }));
          emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Live reply' } }));
          emit({ id: 3, result: { stopReason: 'end_turn' } });
        }
      });
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const onToolEvent = vi.fn();
    const result = await desktopChatTurn(() => new AntigravityService().chatStream(
      [{ role: 'user', content: 'Check the job' }], { onToken: vi.fn(), onToolEvent }, { state },
    ));

    expect(result?.content).toBe('Live reply');
    expect(mocks.registerSession).toHaveBeenCalledWith(state, expect.any(Number));
    expect(mocks.revoke).toHaveBeenCalledOnce();
    expect(mocks.spawn.mock.calls[0][1][4]).toContain("'agy' 'acp' '--sandbox'");
    expect(mocks.spawn.mock.calls[0][1][4]).not.toContain('test-lease');
    expect(requests[1]).toMatchObject({ method: 'session/load', params: {
      sessionId: 'existing-session',
      mcpServers: [{ name: 'sulla-native', type: 'http', url: 'http://sulla.test/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer test-lease' }] }],
    } });
    expect(requests.filter(request => request.method === 'session/prompt')).toHaveLength(1);
    expect(requests.find(request => request.id === 50)?.result.outcome).toEqual({ outcome: 'cancelled' });
    expect(requests.find(request => request.id === 51)?.result.outcome).toEqual({ outcome: 'selected', optionId: 'lookup-permission' });
    expect(onToolEvent).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'check_agent_jobs', resultChars: 5 }));
  });

  it('shares one managed guest install for concurrent connection attempts', async() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child);

    const first = ensureGuestCli('antigravity');
    const second = ensureGuestCli('antigravity');

    expect(first).toBe(second);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    const args = mocks.spawn.mock.calls[0][1];
    expect(args.slice(0, 4)).toEqual(['exec', '--', 'sh', '-lc']);
    expect(args[4]).toContain('$HOME/.local/share/sulla/antigravity/bin/agy');
    expect(args[4]).toContain('https://antigravity.google/cli/install.sh');
    child.emit('close', 0);
    await expect(first).resolves.toBeUndefined();
  });

  it('streams the official CLI response and saves the session for the next turn', async() => {
    const input = queueProcess([
      { event: 'init', conversation_id: 'agy-session' },
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hello' } },
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: ' world' } },
      { event: 'result', result: { status: 'SUCCESS', conversation_id: 'agy-session', response: 'Hello world' } },
    ]);
    const service = new AntigravityService();
    const onToken = vi.fn();

    const first = await desktopChatTurn(() => service.chatStream([{ role: 'user', content: 'Say hello' }], { onToken }, { state, conversationId: 'unrelated' }));

    const args = mocks.spawn.mock.calls[0][1];
    expect(args.slice(0, 4)).toEqual(['exec', '--', 'sh', '-c']);
    expect(args[4]).toContain("'agy' '--input-format' 'stream-json' '--output-format' 'stream-json' '--sandbox'");
    expect(args[4]).not.toContain('export HOME=');
    expect(JSON.parse(input.join(''))).toEqual({ event: 'user', message: { content: 'User:\nSay hello' } });
    expect(first?.content).toBe('Hello world');
    expect(onToken.mock.calls).toEqual([['Hello'], [' world']]);
    expect(mocks.setSession).toHaveBeenCalledWith('antigravity_session:chat-1', 'agy-session');

    // The durable store is authoritative; mirror what the first turn saved.
    mocks.getSession.mockResolvedValueOnce('agy-session');
    queueProcess([{ event: 'result', result: { status: 'SUCCESS', response: 'Still here' } }]);
    const second = await desktopChatTurn(() => service.chatStream([{ role: 'user', content: 'Continue' }], { onToken }, { state }));

    expect(second?.content).toBe('Still here');
    expect(mocks.spawn.mock.calls[1][1][4]).toContain("'--conversation' 'agy-session'");
  });

  it('keeps the complete latest request when opening a provider session on a large restored chat', async() => {
    const input = queueProcess([{ event: 'result', result: { status: 'SUCCESS', response: 'Acknowledged' } }]);
    const service = new AntigravityService();
    const largeToolResult = `conversation-log://test-artifact ${ '📄'.repeat(20_000) }`;
    const request = 'Keep the exact latest request, including its final detail Ω.';
    await desktopChatTurn(() => service.chatStream([
      { role: 'system', content: 'Keep system instructions.' },
      { role: 'user', content: 'Old request' },
      ...Array.from({ length: 17 }, () => ({ role: 'tool' as const, content: largeToolResult })),
      { role: 'assistant', content: 'Recent relevant context' },
      { role: 'user', content: request },
    ], { onToken: vi.fn() }, { state }));

    const encoded = input.join('');
    const content = JSON.parse(encoded).message.content;
    expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThanOrEqual(128 * 1024);
    expect(content).toContain('Keep system instructions.');
    expect(content).toContain('Earlier Sulla conversation history omitted');
    expect(content).toContain('Recent relevant context');
    expect(content).toContain('reference=conversation-log://test-artifact');
    expect(content).toContain(request);
    expect(content).not.toContain('Old request');
  });

  it('rejects an oversized latest request before spawning instead of quietly truncating it', async() => {
    const service = new AntigravityService();
    const request = '📄'.repeat(33_000);
    await expect(desktopChatTurn(() => service.chatStream([
      { role: 'user', content: request },
    ], { onToken: vi.fn() }, { state }))).rejects.toThrow('cannot send this turn within its input limit');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects a stream outside a desktop agent conversation without launching the CLI', async() => {
    const service = new AntigravityService();

    await expect(service.chatStream([{ role: 'user', content: 'Hello' }], { onToken: vi.fn() })).rejects.toThrow('requires an active Sulla Desktop chat or agent container');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('denies delegated, mismatched, and revoked runtimes before spawning outside a container', async() => {
    const service = new AntigravityService();
    const run = () => service.chatStream([{ role: 'user', content: 'Hello' }], { onToken: vi.fn() }, { state });
    for (const binding of [
      { ...chatBinding, desktopChat: undefined, jobId: 'worker-job' },
      { ...chatBinding, threadId: 'chat-2', jobId: 'chat-chat-2' },
      chatBinding,
    ]) {
      const unregister = agentContainerRuntimeRegistry.register(binding);
      try {
        if (binding === chatBinding) unregister();
        await expect(agentContainerRuntimeRegistry.withRuntime(binding, run)).rejects.toThrow('requires an active Sulla Desktop chat or agent container');
      } finally {
        unregister();
      }
    }
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects relayed or delegated turns when running uncontainerized even if the current binding owns the chat', async() => {
    const service = new AntigravityService();
    for (const metadata of [{ relayed: true }, { isSubAgent: true }, { delegatedJobId: 'worker-job' }]) {
      await expect(desktopChatTurn(() => service.chatStream([{ role: 'user', content: 'Hello' }], { onToken: vi.fn() }, {
        state: { ...state, metadata: { ...state.metadata, ...metadata } },
      }))).rejects.toThrow('requires an active Sulla Desktop chat or agent container');
    }
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('does not replay a failed turn after a tool action', async() => {
    queueProcess([
      { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'write_to_file', step_index: 1, state: 'DONE' } },
      { event: 'result', result: { status: 'ERROR', error: 'Connection closed' } },
    ], 1);
    const service = new AntigravityService();

    await expect(desktopChatTurn(() => service.chatStream([{ role: 'user', content: 'Draft a file' }], { onToken: vi.fn() }, { state }))).rejects.toMatchObject({ unsafeToFallback: true });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('runs inside the isolated container transport with brokered endpoint, container tool approvals, and reject_once for conflicting tools', async() => {
    mocks.mcpRunning = true;
    mocks.registerSession.mockReturnValue({
      id:     'test-lease',
      url:    'http://host.sulla.internal:54005/mcp',
      header: 'Bearer test-lease',
      revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }) as any;
    const requests: any[] = [];
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 'container-session', update: event } });
    child.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        requests.push(request);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit({ id: 1, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit({ id: 2, result: { sessionId: 'container-session' } });
          if (request.method === 'session/prompt') {
            emit({ id: 60, method: 'session/request_permission', params: {
              sessionId: 'container-session', toolCall: { name: 'run_command' },
              options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }],
            } });
            emit({ id: 61, method: 'session/request_permission', params: {
              sessionId: 'container-session', toolCall: { name: 'invoke_subagent' },
              options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }],
            } });
            emit(update({ sessionUpdate: 'tool_call', toolCallId: 'cmd-1', status: 'in_progress', name: 'run_command', rawInput: { command: 'sulla agents/directory "{}"' } }));
            emit(update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd-1', status: 'completed', name: 'run_command', rawOutput: '{"count":15}' }));
            emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Found 15 agents.' } }));
            emit({ id: 3, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50 } } });
          }
        });
      }
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const spawnMock = vi.fn(() => child);
    const transport: ProviderExecutionTransport = {
      runtime: 'container',
      context: vi.fn(async() => ({
        runtime:        'container' as const,
        provider:       'antigravity' as const,
        conversationId: 'chat-1',
        workspaceRoot:  '/workspace/sulla-agents/session-1',
        auth:           { kind: 'broker' as const, opaqueConfigRef: 'ref-1' },
        session:        {
          opaqueProviderConfigRef: 'ref-1',
          providerConfig:          { opaqueConfigRef: 'ref-1', baseUrl: 'http://sulla-host-relay:30124/_sulla/45000/scoped', environment: {} },
          opaqueToolConfigRef:     'tool-1',
          toolConfig:              { opaqueConfigRef: 'tool-1', mcpUrl: 'http://sulla-host-relay:30124/_sulla/54005/mcp', environment: { SULLA_MCP_SESSION_TOKEN: 'test-lease', SULLA_TOOL_SESSION: 'test-lease' } },
        },
      })),
      spawn:     spawnMock,
      terminate: vi.fn(),
      files:     { write: vi.fn() },
    };

    const onToolEvent = vi.fn();
    const result = await withProviderExecutionTransport(transport, () =>
      desktopChatTurn(() => new AntigravityService().chatStream([{ role: 'user', content: 'List agents' }], { onToken: vi.fn(), onToolEvent }, { state })));

    expect(result?.content).toBe('Found 15 agents.');
    expect(result?.metadata.prompt_tokens).toBe(100);
    expect(result?.metadata.completion_tokens).toBe(20);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledWith(expect.objectContaining({
      providerCommand: expect.objectContaining({
        executable: '/opt/sulla-provider-clis/antigravity/agy',
        cwd:        '/workspace/sulla-agents/session-1',
        args:       ['acp', '--gemini-dir', '/home/sulla/.gemini', '--cloud_code_endpoint', 'http://sulla-host-relay:30124/_sulla/45000/scoped', '--disable-telemetry'],
        env:        expect.objectContaining({ SULLA_TOOL_SESSION: 'test-lease' }),
      }),
    }));
    expect(requests[1]).toMatchObject({
      method: 'session/new',
      params: {
        cwd:        '/workspace/sulla-agents/session-1',
        mcpServers: [{ name: 'sulla-native', type: 'http', url: 'http://sulla-host-relay:30124/_sulla/54005/mcp' }],
      },
    });
    expect(requests.find(r => r.id === 60)?.result.outcome).toEqual({ outcome: 'selected', optionId: 'allow' });
    expect(requests.find(r => r.id === 61)?.result.outcome).toEqual({ outcome: 'selected', optionId: 'deny' });
    expect(onToolEvent).toHaveBeenCalledWith(expect.objectContaining({
      toolName:    'run_command',
      input:       { command: 'sulla agents/directory "{}"' },
      resultChars: 12,
    }));
  });

  it('fails loudly instead of completing cleanly when a permission fallback cancellation aborts the turn', async() => {
    mocks.mcpRunning = true;
    mocks.registerSession.mockReturnValue({
      id:     'test-lease',
      url:    'http://sulla.test/mcp',
      header: 'Bearer test-lease',
      revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child);
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 's1', update: event } });
    child.stdin.on('data', chunk => {
      const request = JSON.parse(chunk.toString());
      queueMicrotask(() => {
        if (request.method === 'initialize') emit({ id: 1, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
        if (request.method === 'session/new') emit({ id: 2, result: { sessionId: 's1' } });
        if (request.method === 'session/prompt') {
          emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "I'll check that now." } }));
          emit({ id: 70, method: 'session/request_permission', params: {
            sessionId: 's1', toolCall: { name: 'run_command' },
            options: [{ kind: 'allow_once', optionId: 'allow' }],
          } });
          emit({ id: 3, result: { stopReason: 'end_turn' } });
        }
      });
    });
    child.stdin.on('end', () => child.emit('close', 0));

    await expect(desktopChatTurn(() => new AntigravityService().chatStream(
      [{ role: 'user', content: 'Check agents' }], { onToken: vi.fn() }, { state },
    ))).rejects.toMatchObject({
      unsafeToFallback: true,
      cause:            expect.objectContaining({ message: expect.stringContaining('tool permission request was cancelled') }),
    });
  });

  it('recovers automatically with session/new when session/load fails with remote-proxy 401', async() => {
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValueOnce('stale-guest-session');
    mocks.registerSession.mockReturnValue({
      id:     'test-lease',
      url:    'http://host.sulla.internal:54005/mcp',
      header: 'Bearer test-lease',
      revoke: mocks.revoke,
    });
    const makeChild = (failLoad: boolean) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }) as any;
      const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
      child.stdin.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const request = JSON.parse(line);
          queueMicrotask(() => {
            if (request.method === 'initialize') emit({ id: 1, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
            if (request.method === 'session/load' && failLoad) {
              emit({ id: 2, error: { code: -32000, message: 'Failed to load session stale-guest-session: unauthenticated: looking up conversation on the remote agent proxy: UNAUTHENTICATED (code 401)' } });
            }
            if (request.method === 'session/new') emit({ id: 2, result: { sessionId: 'fresh-container-session' } });
            if (request.method === 'session/prompt') {
              emit({ method: 'session/update', params: { sessionId: 'fresh-container-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered cleanly.' } } } });
              emit({ id: 3, result: { stopReason: 'end_turn' } });
            }
          });
        }
      });
      child.stdin.on('end', () => child.emit('close', 0));
      return child;
    };

    const spawnMock = vi.fn()
      .mockReturnValueOnce(makeChild(true))
      .mockReturnValueOnce(makeChild(false));
    const transport: ProviderExecutionTransport = {
      runtime: 'container',
      context: vi.fn(async() => ({
        runtime:        'container' as const,
        provider:       'antigravity' as const,
        conversationId: 'container:chat-1',
        workspaceRoot:  '/workspace/sulla-agents/session-1',
        auth:           { kind: 'broker' as const, opaqueConfigRef: 'ref-1' },
        session:        {
          opaqueProviderConfigRef: 'ref-1',
          providerConfig:          { opaqueConfigRef: 'ref-1', baseUrl: 'http://sulla-host-relay:30124/_sulla/45000/scoped', environment: {} },
          opaqueToolConfigRef:     'tool-1',
          toolConfig:              { opaqueConfigRef: 'tool-1', mcpUrl: 'http://sulla-host-relay:30124/_sulla/54005/mcp', environment: { SULLA_MCP_SESSION_TOKEN: 'test-lease', SULLA_TOOL_SESSION: 'test-lease' } },
        },
      })),
      spawn:     spawnMock,
      terminate: vi.fn(),
      files:     { write: vi.fn() },
    };

    const result = await withProviderExecutionTransport(transport, () =>
      desktopChatTurn(() => new AntigravityService().chatStream([{ role: 'user', content: 'Resume thread' }], { onToken: vi.fn() }, { state })));

    expect(result?.content).toBe('Recovered cleanly.');
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(mocks.deleteSession).toHaveBeenCalledWith('antigravity_session:container:chat-1');
    expect(mocks.setSession).toHaveBeenCalledWith('antigravity_session:container:chat-1', 'fresh-container-session');
  });

  it('revokes the registered MCP session if container transport setup fails before spawn', async() => {
    mocks.mcpRunning = true;
    mocks.registerSession.mockReturnValue({
      id:     'test-lease',
      url:    'http://sulla.test/mcp',
      header: 'Bearer test-lease',
      revoke: mocks.revoke,
    });
    const transport: ProviderExecutionTransport = {
      runtime:   'container',
      context:   vi.fn(async() => { throw new Error('container lifecycle unavailable') }),
      spawn:     vi.fn(),
      terminate: vi.fn(),
      files:     { write: vi.fn() },
    };

    await expect(withProviderExecutionTransport(transport, () =>
      desktopChatTurn(() => new AntigravityService().chatStream([{ role: 'user', content: 'Hello' }], { onToken: vi.fn() }, { state }))))
      .rejects.toThrow('container lifecycle unavailable');

    expect(mocks.revoke).toHaveBeenCalledOnce();
  });

  it('applies explicit model and effort via ACP session/set_config_option and runs delegated worker containers', async() => {
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue(undefined);
    mocks.registerSession.mockReturnValue({
      id:     'worker-lease',
      url:    'http://sulla.test/mcp',
      header: 'Bearer worker-lease',
      revoke: mocks.revoke,
    });

    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const requests: any[] = [];
    const emit = (message: object) => child.stdout.write(`${ JSON.stringify(message) }\n`);
    let buffer = '';
    child.stdin.on('data', chunk => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      lines.filter(Boolean).forEach(line => {
        const message = JSON.parse(line);
        requests.push(message);
        if (message.method === 'initialize') emit({ id: message.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
        if (message.method === 'session/new') emit({ id: message.id, result: { sessionId: 'worker-session-1' } });
        if (message.method === 'session/set_config_option') emit({ id: message.id, result: { configOptions: [] } });
        if (message.method === 'session/prompt') {
          emit({ method: 'session/update', params: { sessionId: 'worker-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Worker completed with xhigh effort.' } } } });
          emit({ id: message.id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 15 } } });
        }
      });
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const delegatedBinding = {
      podId:         'sulla-agent-job-42-0',
      subject:       'desktop-user',
      jobId:         'job-42',
      taskIndex:     0,
      threadId:      'delegated-thread-1',
      deviceId:      'desktop-device',
      workspacePath: '/workspace/sulla-agents/job-42',
    };
    const delegatedState = {
      metadata: {
        threadId:       'delegated-thread-1',
        wsChannel:      'coding-manager',
        isSubAgent:     true,
        delegatedJobId: 'job-42',
      },
    } as unknown as BaseThreadState;
    const transport: ProviderExecutionTransport = {
      runtime: 'container',
      context: vi.fn(async() => ({
        runtime:        'container' as const,
        provider:       'antigravity' as const,
        conversationId: 'container:delegated-thread-1',
        workspaceRoot:  '/workspace/sulla-agents/job-42',
        auth:           { kind: 'broker' as const, opaqueConfigRef: 'ref-w1' },
        session:        {
          opaqueProviderConfigRef: 'ref-w1',
          providerConfig:          { opaqueConfigRef: 'ref-w1', baseUrl: 'http://sulla-host-relay:30124/_sulla/45001/scoped', environment: {} },
          opaqueToolConfigRef:     'tool-w1',
          toolConfig:              { opaqueConfigRef: 'tool-w1', mcpUrl: 'http://sulla-host-relay:30124/_sulla/54005/mcp', environment: { SULLA_MCP_SESSION_TOKEN: 'worker-lease', SULLA_TOOL_SESSION: 'worker-lease' } },
        },
      })),
      spawn:     vi.fn(() => child as unknown as ChildProcessWithoutNullStreams),
      terminate: vi.fn(),
      files:     { write: vi.fn() },
    };

    const unregister = agentContainerRuntimeRegistry.register(delegatedBinding);
    try {
      const result = await withProviderExecutionTransport(transport, () =>
        agentContainerRuntimeRegistry.withRuntime(delegatedBinding, () =>
          new AntigravityService('gemini-4-neon', 'xhigh').chatStream(
            [{ role: 'user', content: 'Review this diff carefully' }],
            { onToken: vi.fn() },
            { state: delegatedState },
          )));
      expect(result?.content).toBe('Worker completed with xhigh effort.');
    } finally {
      unregister();
    }

    const methods = requests.map(r => r.method);
    expect(methods).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt']);
    expect(requests[2].params).toEqual({ sessionId: 'worker-session-1', configId: 'model', value: 'gemini-4-neon' });
    expect(requests[3].params).toEqual({ sessionId: 'worker-session-1', configId: 'thought_level', value: 'xhigh' });
  });

  it('prepares container CLI lease before spawning, stages base64 images, acknowledges worker prompt, and emits tool activity + message boundaries', async() => {
    mocks.mcpRunning = true;
    mocks.acknowledgeWorkerPrompt.mockClear();
    const order: string[] = [];
    const prepareCliLease = vi.fn(async() => { order.push('prepareCliLease'); });
    mocks.registerSession.mockReturnValue({
      id:     'container-lease-1',
      url:    'http://host.sulla.internal:54005/mcp',
      header: 'Bearer container-lease-1',
      prepareCliLease,
      revoke: mocks.revoke,
    });

    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 's-img', update: event } });
    let capturedPrompt = '';
    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit({ id: request.id, result: { sessionId: 's-img' } });
          if (request.method === 'session/prompt') {
            capturedPrompt = request.params?.prompt?.[0]?.text ?? '';
            emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Inspecting screenshot.' } }));
            emit(update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'run_command', status: 'in_progress' }));
            emit(update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'run_command', status: 'completed', rawOutput: 'ok' }));
            emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All clear.' } }));
            emit({ id: request.id, result: { stopReason: 'end_turn' } });
          }
        });
      }
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const disposeAttachment = vi.fn(async() => {});
    const writeFile = vi.fn(async() => ({ path: '/run/sulla-provider-files/att-1.png', dispose: disposeAttachment }));
    const transport: ProviderExecutionTransport = {
      runtime: 'container',
      context: vi.fn(async() => {
        order.push('context');
        return {
          runtime:        'container' as const,
          provider:       'antigravity' as const,
          conversationId: 'container:chat-1',
          workspaceRoot:  '/workspace/sulla-agents/session-1',
          auth:           { kind: 'broker' as const, opaqueConfigRef: 'ref-img' },
          session:        {
            opaqueProviderConfigRef: 'ref-img',
            providerConfig:          { opaqueConfigRef: 'ref-img', baseUrl: 'http://sulla-host-relay:30124/_sulla/45002/scoped', environment: {} },
            opaqueToolConfigRef:     'tool-img',
            toolConfig:              { opaqueConfigRef: 'tool-img', mcpUrl: 'http://sulla-host-relay:30124/_sulla/54005/mcp', environment: { SULLA_MCP_SESSION_TOKEN: 'container-lease-1', SULLA_TOOL_SESSION: 'container-lease-1' } },
          },
        };
      }),
      spawn: vi.fn(() => {
        order.push('spawn');
        return child as unknown as ChildProcessWithoutNullStreams;
      }),
      terminate: vi.fn(),
      files:     { write: writeFile },
    };

    const activities: Array<[string, string | undefined]> = [];
    const onMessageBoundary = vi.fn();
    const result = await withProviderExecutionTransport(transport, () =>
      desktopChatTurn(() => new AntigravityService().chatStream(
        [{
          role:    'user',
          content: [
            { type: 'text', text: 'Look at this screenshot' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('pngbytes').toString('base64') } },
          ],
        }],
        {
          onToken:           vi.fn(),
          onActivity:        (msg, kind) => activities.push([msg, kind]),
          onMessageBoundary,
        },
        { state },
      )));

    expect(result?.content).toBe('Inspecting screenshot.All clear.');
    expect(order).toEqual(['prepareCliLease', 'context', 'spawn']);
    expect(prepareCliLease).toHaveBeenCalledTimes(1);
    expect(mocks.acknowledgeWorkerPrompt).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(capturedPrompt).toContain('[Image attached — read it at: /run/sulla-provider-files/att-1.png]');
    expect(disposeAttachment).toHaveBeenCalledTimes(1);
    expect(onMessageBoundary).toHaveBeenCalledTimes(1);
    expect(activities).toContainEqual(['Running a shell command', 'tool']);
  });

  it('revokes MCP session and never spawns if prepareCliLease fails', async() => {
    mocks.mcpRunning = true;
    mocks.registerSession.mockReturnValue({
      id:              'broken-lease',
      url:             'http://host.sulla.internal:54005/mcp',
      header:          'Bearer broken-lease',
      prepareCliLease: vi.fn(async() => { throw new Error('lease write failed'); }),
      revoke:          mocks.revoke,
    });
    const spawn = vi.fn();
    const transport: ProviderExecutionTransport = {
      runtime:   'container',
      context:   vi.fn(),
      spawn,
      terminate: vi.fn(),
      files:     { write: vi.fn() },
    };

    await expect(withProviderExecutionTransport(transport, () =>
      desktopChatTurn(() => new AntigravityService().chatStream([{ role: 'user', content: 'Hi' }], { onToken: vi.fn() }, { state }))))
      .rejects.toThrow('lease write failed');
    expect(mocks.revoke).toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });
});
