// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AntigravityService } from '../../../languagemodels/AntigravityService';
import { agentContainerRuntimeRegistry } from '../../../services/AgentContainerRuntimeRegistry';

import { ensureGuestCli } from '@pkg/backend/guestClis';

import type { BaseThreadState } from '../../../nodes/Graph';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), getSession: vi.fn(), setSession: vi.fn(), registerSession: vi.fn(), revoke: vi.fn(), mcpRunning: false }));

vi.mock('@pkg/main/MCPServerHost', () => ({ getMCPServerHost: () => ({ running: mocks.mcpRunning, registerSession: mocks.registerSession }) }));
vi.mock('child_process', async(importOriginal) => ({ ...await importOriginal<object>(), spawn: mocks.spawn }));
vi.mock('@pkg/utils/logging', () => ({ default: new Proxy({}, { get: (_target, topic) => typeof topic === 'string' ? console : undefined }) }));
vi.mock('../../../languagemodels/providerSessionStore', () => ({
  providerSessionStore: { get: mocks.getSession, set: mocks.setSession },
}));
vi.mock('../../../tools/agents/workerMessaging', () => ({ prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => Promise.resolve(prompt) }));
vi.mock('../../../usage/providerUsage', () => ({ recordCliUsage: () => Promise.resolve() }));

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
      [{ role: 'user', content: 'Check the job' }], { onToolEvent }, { state },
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

    await expect(service.chatStream([{ role: 'user', content: 'Hello' }], { onToken: vi.fn() })).rejects.toThrow('available in Sulla Desktop chat');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('denies delegated, mismatched, and revoked runtimes before spawning', async() => {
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
        await expect(agentContainerRuntimeRegistry.withRuntime(binding, run)).rejects.toThrow('available in Sulla Desktop chat');
      } finally {
        unregister();
      }
    }
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects relayed or delegated turns even when the current binding owns the chat', async() => {
    const service = new AntigravityService();
    for (const metadata of [{ relayed: true }, { isSubAgent: true }, { delegatedJobId: 'worker-job' }]) {
      await expect(desktopChatTurn(() => service.chatStream([{ role: 'user', content: 'Hello' }], { onToken: vi.fn() }, {
        state: { ...state, metadata: { ...state.metadata, ...metadata } },
      }))).rejects.toThrow('available in Sulla Desktop chat');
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
});
