// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AntigravityQuotaNotice, AntigravityService } from '../../../languagemodels/AntigravityService';
import { QuotaExceeded } from '../../../languagemodels/failures';
import { withProviderExecutionTransport, type ProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';
import { ProviderQuotaGateHolder } from '../../../languagemodels/quota';
import { agentContainerRuntimeRegistry } from '../../../services/AgentContainerRuntimeRegistry';
import { injectSteer, isPendingSteer } from '../../../utils/steerChannel';

import { buildAntigravityGuestInstallScript, ensureGuestCli } from '@pkg/backend/guestClis';

import type { BaseThreadState } from '../../../nodes/Graph';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), getSession: vi.fn(), setSession: vi.fn(), deleteSession: vi.fn(), registerSession: vi.fn(), acquireContainerSession: vi.fn(), revoke: vi.fn(), acknowledge: vi.fn(), mcpRunning: false }));

vi.mock('@pkg/main/MCPServerHost', () => ({
  getMCPServerHost: () => ({
    running:                 mocks.mcpRunning,
    registerSession:         mocks.registerSession,
    acquireContainerSession: (...args: any[]) => mocks.acquireContainerSession.getMockImplementation()
      ? mocks.acquireContainerSession(...args)
      : { session: mocks.registerSession(...args), persistent: false, reused: false },
  }),
}));
vi.mock('child_process', async(importOriginal) => ({ ...await importOriginal<object>(), spawn: mocks.spawn }));
vi.mock('@pkg/utils/logging', () => ({ default: new Proxy({}, { get: (_target, topic) => typeof topic === 'string' ? console : undefined }) }));
vi.mock('../../../languagemodels/providerSessionStore', () => ({
  providerSessionStore: { get: mocks.getSession, set: mocks.setSession, delete: mocks.deleteSession },
}));
vi.mock('../../../tools/agents/workerMessaging', () => ({
  prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => Promise.resolve({ prompt, acknowledge: mocks.acknowledge }),
}));
vi.mock('../../../usage/providerUsage', () => ({ recordCliUsage: () => Promise.resolve(), recordAgentThreadTokenUsage: () => Promise.resolve() }));
vi.mock('../../../database/models/MeterableUsageModel', () => ({ MeterableUsageModel: { accrue: () => Promise.resolve() } }));
vi.mock('../../../languagemodels/antigravityProfile', () => ({
  antigravityConversationKey: (threadId: string) => Promise.resolve(threadId),
}));
// CLI start admission (#3854) is covered by WakeAdmission specs; these unit turns use fake EventEmitter child processes.
vi.mock('../../../languagemodels/ModelCliStartAdmission', () => ({
  ModelCliStartAdmission: class {
    start(_signal: unknown, _priority: unknown, spawn: () => any, onSpawn?: (proc: any, startedAtMs: number) => void) {
      const proc = spawn();
      onSpawn?.(proc, Date.now());
      return Promise.resolve(proc);
    }
  },
}));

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
    mocks.acknowledge.mockResolvedValue(undefined);
  });
  // The quota-notice turn records a real Antigravity wait on the shared gate; drop it so later turns are not refused.
  afterEach(() => ProviderQuotaGateHolder.reset());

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
    expect(args[4]).toContain('https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests');
    expect(args[4]).toContain('sha512sum');
    child.emit('close', 0);
    await expect(first).resolves.toBeUndefined();
  });

  it('builds a syntactically valid manifest-verified Antigravity guest script with Alpine/musl self-dispatching wrapper', () => {
    const script = buildAntigravityGuestInstallScript('ghcr.io/merchantprotocol/sulla-agent:test');
    const outerSyntax = spawnSync('sh', ['-n', '-c', script], { encoding: 'utf8' });
    expect(outerSyntax.status, outerSyntax.stderr).toBe(0);
    expect(script).toContain('https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests');
    expect(script).toContain('https://storage\\\\.googleapis\\\\.com/antigravity-public/antigravity-cli/');
    expect(script).toContain('sha512sum "$payload"');
    expect(script).toContain('if "$stage/agy" --version >/dev/null 2>&1; then');
    expect(script).toContain('exec "$DIR/agy.real" "$@"');
    expect(script).toContain('--label com.sulla.workload=antigravity-vm-helper');
    expect(script).toContain('"$tmp_target" --version >/dev/null 2>&1');
    expect(script.indexOf('mv -f "$tmp_target" "$target"')).toBeGreaterThan(script.indexOf('sha512sum "$payload"'));
    // Extract and syntax-check the emitted self-dispatching wrapper script itself.
    const start = script.indexOf("cat <<'SULLA_AGY_WRAPPER'");
    const end = script.indexOf('\nSULLA_AGY_WRAPPER');
    const wrapperBody = script.slice(script.indexOf('\n', start) + 1, end);
    const wrapperScript = `#!/bin/sh\nset -eu\nIMAGE='ghcr.io/merchantprotocol/sulla-agent:test'\n${ wrapperBody }\n`;
    const wrapperSyntax = spawnSync('sh', ['-n'], { input: wrapperScript, encoding: 'utf8' });
    expect(wrapperSyntax.status, wrapperSyntax.stderr).toBe(0);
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

  it('rejects a reply that is only the agy quota notice instead of completing the turn', async() => {
    const notice = '\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 16h8m49s.';
    queueProcess([
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: notice } },
      { event: 'result', result: { status: 'SUCCESS', conversation_id: 'agy-session', response: notice } },
    ]);
    const service = new AntigravityService();

    const failure = await desktopChatTurn(() => service.chatStream([{ role: 'user', content: 'Do the work' }], { onToken: vi.fn() }, { state })).catch(error => error);

    expect(failure).toBeInstanceOf(QuotaExceeded);
    expect(failure).toMatchObject({ providerId: 'antigravity', retryAfterSeconds: (16 * 3600) + (8 * 60) + 49 });
  });

  it('only treats a short reply that leads with the quota notice as a quota failure', () => {
    const notice = new AntigravityQuotaNotice();

    expect(notice.failureFor('Quota exceeded. Resets in 2d 3h')).toMatchObject({ retryAfterSeconds: (2 * 86_400) + (3 * 3600) });
    expect(notice.failureFor('\u26a0\ufe0f Individual quota reached.')).toMatchObject({ retryAfterSeconds: undefined });
    expect(notice.failureFor('The tests explain why the individual quota reached zero.')).toBeUndefined();
    expect(notice.failureFor(`Quota reached ${ 'x'.repeat(500) }`)).toBeUndefined();
    expect(notice.failureFor(undefined)).toBeUndefined();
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
        args:       ['acp'],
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
    expect(requests.find(r => r.method === 'session/prompt')?.params?.prompt?.[0]?.text).toContain('Never invoke built-in Antigravity orchestration tools');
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

  it('steers live mid-turn over ACP via session/cancel + follow-up session/prompt on the same session', async() => {
    // risk: Send now on Antigravity ACP previously stayed deferred until the whole turn ended instead of steering live
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue(undefined);
    mocks.registerSession.mockReturnValue({
      id: 'steer-lease', url: 'http://sulla.test/mcp', header: 'Bearer steer-lease', revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child);
    const requests: any[] = [];
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 'acp-steer-1', update: event } });
    let promptCount = 0;
    let initialPromptId = 0;
    let firstPromptReady!: () => void;
    const waitFirstPrompt = new Promise<void>(resolve => { firstPromptReady = resolve });

    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        requests.push(request);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit({ id: request.id, result: { sessionId: 'acp-steer-1' } });
          if (request.method === 'session/prompt') {
            promptCount++;
            if (promptCount === 1) {
              initialPromptId = request.id;
              emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting long essay...' } }));
              firstPromptReady();
            } else {
              emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Switched to summary.' } }));
              emit({ id: request.id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 25, cachedReadTokens: 80 } } });
            }
          }
          if (request.method === 'session/cancel') {
            // Permission request racing cancel must be denied without aborting the follow-up prompt
            emit({ id: 77, method: 'session/request_permission', params: {
              sessionId: 'acp-steer-1', toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'sulla-native' } },
              options: [{ kind: 'allow_once', optionId: 'allow' }],
            } });
            emit({ id: initialPromptId, result: { stopReason: 'cancelled', usage: { inputTokens: 100, outputTokens: 15 } } });
          }
        });
      }
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const liveState = { messages: [{ role: 'user', content: 'Write a long essay' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
    const onActivity = vi.fn();
    const onMessageBoundary = vi.fn();
    const runPromise = desktopChatTurn(() => new AntigravityService().chatStream(
      liveState.messages,
      { onToken: vi.fn(), onActivity, onMessageBoundary },
      { state: liveState },
    ));

    await waitFirstPrompt;
    const steer: any = { role: 'user', content: 'Actually just summarize in one line', metadata: {} };
    expect(injectSteer(liveState, steer)).toBe(true);
    expect(isPendingSteer(steer)).toBe(false);

    const result = await runPromise;
    expect(result?.content).toBe('Starting long essay...\n\nSwitched to summary.');
    expect(result?.metadata.prompt_tokens).toBe(220);
    expect(result?.metadata.completion_tokens).toBe(40);
    expect(onMessageBoundary).toHaveBeenCalledTimes(1);
    expect(onActivity).toHaveBeenCalledWith('Steering Google Antigravity with your message…');
    expect(onActivity).toHaveBeenCalledWith('Google Antigravity picked up your message');

    const cancelReq = requests.find(r => r.method === 'session/cancel');
    expect(cancelReq).toEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-steer-1' } });
    const prompts = requests.filter(r => r.method === 'session/prompt');
    expect(prompts).toHaveLength(2);
    expect(prompts[1].id).toBeGreaterThanOrEqual(100);
    expect(prompts[1].params.sessionId).toBe('acp-steer-1');
    expect(prompts[1].params.prompt[0].text).toContain('Actually just summarize in one line');
    expect(requests.find(r => r.id === 77)?.result.outcome).toEqual({ outcome: 'cancelled' });
  });

  it('defers a steer while an ACP tool is in flight and admits it immediately once the tool finishes', async() => {
    // risk: cancelling mid-tool could abort a half-applied side effect; deferring until tool completion keeps it safe and live
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue(undefined);
    mocks.registerSession.mockReturnValue({
      id: 'tool-steer-lease', url: 'http://sulla.test/mcp', header: 'Bearer tool-steer-lease', revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child);
    const requests: any[] = [];
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 'acp-tool-1', update: event } });
    let promptCount = 0;
    let initialPromptId = 0;
    let toolStarted!: () => void;
    const waitToolStarted = new Promise<void>(resolve => { toolStarted = resolve });

    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        requests.push(request);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit({ id: request.id, result: { sessionId: 'acp-tool-1' } });
          if (request.method === 'session/prompt') {
            promptCount++;
            if (promptCount === 1) {
              initialPromptId = request.id;
              emit(update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', status: 'in_progress', name: 'run_command' }));
              toolStarted();
            } else {
              emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Got your post-tool steer.' } }));
              emit({ id: request.id, result: { stopReason: 'end_turn' } });
            }
          }
          if (request.method === 'session/cancel') {
            emit({ id: initialPromptId, result: { stopReason: 'cancelled' } });
          }
        });
      }
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const liveState = { messages: [{ role: 'user', content: 'Run check' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
    const onActivity = vi.fn();
    const onDelivered = vi.fn();
    const runPromise = desktopChatTurn(() => new AntigravityService().chatStream(
      liveState.messages,
      { onToken: vi.fn(), onActivity },
      { state: liveState },
    ));

    await waitToolStarted;
    await new Promise(resolve => setTimeout(resolve, 0));
    const steer: any = { role: 'user', content: 'Check staging next', metadata: {} };
    expect(injectSteer(liveState, steer, { onDelivered })).toBe(false);
    expect(isPendingSteer(steer)).toBe(true);
    expect(onDelivered).not.toHaveBeenCalled();
    expect(requests.some(r => r.method === 'session/cancel')).toBe(false);
    expect(onActivity).toHaveBeenCalledWith(expect.stringMatching(/after (its|the) current step/i));

    // Finish the in-flight tool -> reofferPendingSteers immediately admits the steer
    emit(update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', name: 'run_command', rawOutput: 'ok' }));

    const result = await runPromise;
    expect(result?.content).toBe('Got your post-tool steer.');
    expect(onDelivered).toHaveBeenCalledTimes(1);
    expect(isPendingSteer(steer)).toBe(false);
    expect(requests.filter(r => r.method === 'session/cancel')).toHaveLength(1);
    expect(requests.filter(r => r.method === 'session/prompt')).toHaveLength(2);
  });

  it('still delivers the steered prompt when end_turn beats session/cancel', async() => {
    // risk: if the initial prompt finishes with end_turn right as session/cancel is sent, the queued steer must not be dropped
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue(undefined);
    mocks.registerSession.mockReturnValue({
      id: 'race-lease', url: 'http://sulla.test/mcp', header: 'Bearer race-lease', revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child);
    const requests: any[] = [];
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 'acp-race-1', update: event } });
    let promptCount = 0;
    let initialPromptId = 0;
    let firstPromptReady!: () => void;
    const waitFirstPrompt = new Promise<void>(resolve => { firstPromptReady = resolve });

    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        requests.push(request);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit({ id: request.id, result: { sessionId: 'acp-race-1' } });
          if (request.method === 'session/prompt') {
            promptCount++;
            if (promptCount === 1) {
              initialPromptId = request.id;
              emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First done.' } }));
              firstPromptReady();
            } else {
              emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' Steered done.' } }));
              emit({ id: request.id, result: { stopReason: 'end_turn' } });
            }
          }
          if (request.method === 'session/cancel') {
            // Simulate end_turn winning the race before cancel took effect
            emit({ id: initialPromptId, result: { stopReason: 'end_turn' } });
          }
        });
      }
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const liveState = { messages: [{ role: 'user', content: 'First task' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
    const onMessageBoundary = vi.fn();
    const runPromise = desktopChatTurn(() => new AntigravityService().chatStream(
      liveState.messages,
      { onToken: vi.fn(), onMessageBoundary },
      { state: liveState },
    ));

    await waitFirstPrompt;
    const steer: any = { role: 'user', content: 'Follow-up race steer', metadata: {} };
    expect(injectSteer(liveState, steer)).toBe(true);

    const result = await runPromise;
    expect(result?.content).toBe('First done.\n\n Steered done.');
    expect(onMessageBoundary).toHaveBeenCalledTimes(1);
    expect(requests.filter(r => r.method === 'session/prompt')).toHaveLength(2);
  });

  it('hands unconsumed ACP steers back to state.messages if the process fails before the steered prompt starts', async() => {
    // risk: a crash between session/cancel and the follow-up prompt must never drop an accepted steer
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue(undefined);
    mocks.registerSession.mockReturnValue({
      id: 'crash-lease', url: 'http://sulla.test/mcp', header: 'Bearer crash-lease', revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
    mocks.spawn.mockReturnValueOnce(child);
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    let firstPromptReady!: () => void;
    const waitFirstPrompt = new Promise<void>(resolve => { firstPromptReady = resolve });

    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit({ id: request.id, result: { sessionId: 'acp-crash-1' } });
          if (request.method === 'session/prompt') {
            emit({ method: 'session/update', params: { sessionId: 'acp-crash-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } } });
            firstPromptReady();
          }
          if (request.method === 'session/cancel') {
            child.emit('close', 1);
          }
        });
      }
    });

    const liveState = { messages: [{ role: 'user', content: 'Initial' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
    const runPromise = desktopChatTurn(() => new AntigravityService().chatStream(
      liveState.messages,
      { onToken: vi.fn() },
      { state: liveState },
    ));

    await waitFirstPrompt;
    const steer: any = { role: 'user', content: 'Do not lose me on crash', metadata: {} };
    expect(injectSteer(liveState, steer)).toBe(true);
    expect(isPendingSteer(steer)).toBe(false);

    await expect(runPromise).rejects.toThrow();
    expect(isPendingSteer(steer)).toBe(true);
  });

  it('defers a steer after permission approval before the tool_call update arrives, then steers after tool completion', async() => {
    // risk: approving session/request_permission starts the tool before tool_call arrives; cancelling in that window aborts a live tool
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue(undefined);
    mocks.registerSession.mockReturnValue({
      id: 'perm-window-lease', url: 'http://sulla.test/mcp', header: 'Bearer perm-window-lease', revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child);
    const requests: any[] = [];
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 'acp-perm-1', update: event } });
    let promptCount = 0;
    let initialPromptId = 0;
    let permissionApproved!: () => void;
    const waitPermissionApproved = new Promise<void>(resolve => { permissionApproved = resolve });

    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        requests.push(request);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit({ id: request.id, result: { sessionId: 'acp-perm-1' } });
          if (request.method === 'session/prompt') {
            promptCount++;
            if (promptCount === 1) {
              initialPromptId = request.id;
              emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking tool...' } }));
              emit({ id: 88, method: 'session/request_permission', params: {
                sessionId: 'acp-perm-1',
                toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'sulla-native' } },
                options: [{ kind: 'allow_once', optionId: 'allow' }],
              } });
            } else {
              emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done after tool.' } }));
              emit({ id: request.id, result: { stopReason: 'end_turn' } });
            }
          }
          if (request.id === 88) permissionApproved();
          if (request.method === 'session/cancel') {
            emit({ id: initialPromptId, result: { stopReason: 'cancelled' } });
          }
        });
      }
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const liveState = { messages: [{ role: 'user', content: 'Run MCP check' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
    const onDelivered = vi.fn();
    const runPromise = desktopChatTurn(() => new AntigravityService().chatStream(
      liveState.messages,
      { onToken: vi.fn() },
      { state: liveState },
    ));

    await waitPermissionApproved;
    const steer: any = { role: 'user', content: 'Steer after tool finishes', metadata: {} };
    expect(injectSteer(liveState, steer, { onDelivered })).toBe(false);
    expect(isPendingSteer(steer)).toBe(true);
    expect(onDelivered).not.toHaveBeenCalled();
    expect(requests.some(r => r.method === 'session/cancel')).toBe(false);

    // Now the tool_call update arrives and completes
    emit(update({ sessionUpdate: 'tool_call', toolCallId: 'mcp-1', status: 'in_progress', name: 'call_mcp_tool' }));
    expect(requests.some(r => r.method === 'session/cancel')).toBe(false);
    emit(update({ sessionUpdate: 'tool_call_update', toolCallId: 'mcp-1', status: 'completed', name: 'call_mcp_tool', rawOutput: 'ok' }));

    const result = await runPromise;
    expect(result?.content).toBe('Checking tool...\n\nDone after tool.');
    expect(onDelivered).toHaveBeenCalledTimes(1);
    expect(requests.filter(r => r.method === 'session/cancel')).toHaveLength(1);
  });

  it('holds steers and worker acknowledgement until the first session/update confirms provider progress', async() => {
    // risk: acknowledging worker prompts or cancelling before any session/update loses unstarted prompt context on immediate failure
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue(undefined);
    mocks.registerSession.mockReturnValue({
      id: 'progress-lease', url: 'http://sulla.test/mcp', header: 'Bearer progress-lease', revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child);
    const requests: any[] = [];
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 'acp-progress-1', update: event } });
    let promptCount = 0;
    let initialPromptId = 0;
    let promptSent!: () => void;
    const waitPromptSent = new Promise<void>(resolve => { promptSent = resolve });

    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        requests.push(request);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit({ id: request.id, result: { sessionId: 'acp-progress-1' } });
          if (request.method === 'session/prompt') {
            promptCount++;
            if (promptCount === 1) {
              initialPromptId = request.id;
              promptSent();
            } else {
              emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Steered cleanly.' } }));
              emit({ id: request.id, result: { stopReason: 'end_turn' } });
            }
          }
          if (request.method === 'session/cancel') {
            emit({ id: initialPromptId, result: { stopReason: 'cancelled' } });
          }
        });
      }
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const liveState = { messages: [{ role: 'user', content: 'Wait for progress' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
    const runPromise = desktopChatTurn(() => new AntigravityService().chatStream(
      liveState.messages,
      { onToken: vi.fn() },
      { state: liveState },
    ));

    await waitPromptSent;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mocks.acknowledge).not.toHaveBeenCalled();

    const steer: any = { role: 'user', content: 'Early steer before update', metadata: {} };
    expect(injectSteer(liveState, steer)).toBe(false);
    expect(isPendingSteer(steer)).toBe(true);
    expect(requests.some(r => r.method === 'session/cancel')).toBe(false);

    // First provider update arrives -> acknowledges worker prompt and admits deferred steer
    emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Initial output.' } }));

    const result = await runPromise;
    expect(mocks.acknowledge).toHaveBeenCalledTimes(1);
    expect(result?.content).toBe('Initial output.\n\nSteered cleanly.');
    expect(isPendingSteer(steer)).toBe(false);
    expect(requests.filter(r => r.method === 'session/cancel')).toHaveLength(1);
  });

  it('supports consecutive steers with prompt ids and usage accumulation, and hands back unconfirmed steers on follow-up failure', async() => {
    // risk: back-to-back steers must accumulate usage, gate until each follow-up makes progress, and hand back unconfirmed steers on failure
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue(undefined);
    mocks.registerSession.mockReturnValue({
      id: 'multi-steer-lease', url: 'http://sulla.test/mcp', header: 'Bearer multi-steer-lease', revoke: mocks.revoke,
    });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child);
    const requests: any[] = [];
    const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
    const update = (event: object) => ({ method: 'session/update', params: { sessionId: 'acp-multi-1', update: event } });
    let activePromptId = 0;
    let prompt1Ready!: () => void;
    let prompt2Sent!: () => void;
    let prompt3Sent!: () => void;
    const waitPrompt1Ready = new Promise<void>(resolve => { prompt1Ready = resolve });
    const waitPrompt2Sent = new Promise<void>(resolve => { prompt2Sent = resolve });
    const waitPrompt3Sent = new Promise<void>(resolve => { prompt3Sent = resolve });

    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        requests.push(request);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit({ id: request.id, result: { sessionId: 'acp-multi-1' } });
          if (request.method === 'session/prompt') {
            activePromptId = request.id;
            if (request.id === 3) {
              emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 1.' } }));
              prompt1Ready();
            } else if (request.id === 100) {
              prompt2Sent();
            } else if (request.id === 101) {
              prompt3Sent();
            }
          }
          if (request.method === 'session/cancel') {
            const usage = activePromptId === 3
              ? { inputTokens: 100, outputTokens: 10 }
              : { inputTokens: 150, outputTokens: 20 };
            emit({ id: activePromptId, result: { stopReason: 'cancelled', usage } });
          }
        });
      }
    });
    child.stdin.on('end', () => child.emit('close', 0));

    const liveState = { messages: [{ role: 'user', content: 'Start' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
    const runPromise = desktopChatTurn(() => new AntigravityService().chatStream(
      liveState.messages,
      { onToken: vi.fn() },
      { state: liveState },
    ));

    await waitPrompt1Ready;
    const steer1: any = { role: 'user', content: 'First steer', metadata: {} };
    expect(injectSteer(liveState, steer1)).toBe(true);

    await waitPrompt2Sent;
    await new Promise(resolve => setTimeout(resolve, 0));
    // Before prompt 100 emits any session/update, steer 2 must be deferred rather than cancelling zero-progress prompt 100
    const steer2: any = { role: 'user', content: 'Second steer', metadata: {} };
    expect(injectSteer(liveState, steer2)).toBe(false);
    expect(requests.filter(r => r.method === 'session/cancel')).toHaveLength(1);

    // Prompt 100 emits progress -> steer 2 is admitted and cancels prompt 100
    emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 2.' } }));
    await waitPrompt3Sent;
    emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 3.' } }));
    emit({ id: 101, result: { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 30 } } });

    const result = await runPromise;
    expect(requests.filter(r => r.method === 'session/prompt').map(r => r.id)).toEqual([3, 100, 101]);
    expect(result?.content).toBe('Part 1.\n\nPart 2.\n\nPart 3.');
    expect(result?.metadata.prompt_tokens).toBe(450);
    expect(result?.metadata.completion_tokens).toBe(60);

    // Second run: follow-up prompt 100 fails before any session/update -> steer 1 must return to pending
    const child2 = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    mocks.spawn.mockReturnValueOnce(child2);
    const emit2 = (event: object) => child2.stdout.write(`${ JSON.stringify(event) }\n`);
    let p1Ready2!: () => void;
    const waitP1Ready2 = new Promise<void>(resolve => { p1Ready2 = resolve });
    child2.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        queueMicrotask(() => {
          if (request.method === 'initialize') emit2({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emit2({ id: request.id, result: { sessionId: 'acp-multi-fail' } });
          if (request.method === 'session/prompt') {
            if (request.id === 3) {
              emit2({ method: 'session/update', params: { sessionId: 'acp-multi-fail', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } } });
              p1Ready2();
            } else {
              emit2({ id: request.id, error: { code: -32000, message: 'Follow-up prompt failed' } });
            }
          }
          if (request.method === 'session/cancel') emit2({ id: 3, result: { stopReason: 'cancelled' } });
        });
      }
    });
    child2.stdin.on('end', () => child2.emit('close', 0));

    const failState = { messages: [{ role: 'user', content: 'Start 2' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
    const failRun = desktopChatTurn(() => new AntigravityService().chatStream(
      failState.messages,
      { onToken: vi.fn() },
      { state: failState },
    ));
    await waitP1Ready2;
    const unconfirmedSteer: any = { role: 'user', content: 'Hand me back on follow-up error', metadata: {} };
    expect(injectSteer(failState, unconfirmedSteer)).toBe(true);
    expect(isPendingSteer(unconfirmedSteer)).toBe(false);

    await expect(failRun).rejects.toThrow();
    expect(isPendingSteer(unconfirmedSteer)).toBe(true);
  });

  it('hands unconsumed steers back on AbortSignal abort and stall watchdog timeout', async() => {
    // risk: aborting or stalling while a deferred steer is queued must return it to steerPending via closeSteering(true)
    mocks.mcpRunning = true;
    mocks.getSession.mockResolvedValue(undefined);
    mocks.registerSession.mockReturnValue({
      id: 'abort-stall-lease', url: 'http://sulla.test/mcp', header: 'Bearer abort-stall-lease', revoke: mocks.revoke,
    });

    // 1. AbortSignal abort
    const childAbort = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true),
    });
    mocks.spawn.mockReturnValueOnce(childAbort);
    const emitAbort = (event: object) => childAbort.stdout.write(`${ JSON.stringify(event) }\n`);
    let abortPromptSent!: () => void;
    const waitAbortPromptSent = new Promise<void>(resolve => { abortPromptSent = resolve });
    childAbort.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        queueMicrotask(() => {
          if (request.method === 'initialize') emitAbort({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
          if (request.method === 'session/new') emitAbort({ id: request.id, result: { sessionId: 'acp-abort-1' } });
          if (request.method === 'session/prompt') abortPromptSent();
        });
      }
    });
    childAbort.stdin.on('end', () => childAbort.emit('close', 0));

    const abortState = { messages: [{ role: 'user', content: 'Abortable' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
    const controller = new AbortController();
    const abortRun = desktopChatTurn(() => new AntigravityService().chatStream(
      abortState.messages,
      { onToken: vi.fn() },
      { state: abortState, signal: controller.signal },
    ));
    await waitAbortPromptSent;
    const abortSteer: any = { role: 'user', content: 'Keep after abort', metadata: {} };
    expect(injectSteer(abortState, abortSteer)).toBe(false);
    controller.abort();
    await expect(abortRun).rejects.toMatchObject({ name: 'AbortError' });
    expect(isPendingSteer(abortSteer)).toBe(true);

    // 2. Stall watchdog timeout (fake timers)
    vi.useFakeTimers();
    try {
      const childStall = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null as number | null, kill: vi.fn(() => true),
      });
      let spawnedMain = false;
      mocks.spawn.mockImplementation(() => {
        if (!spawnedMain) {
          spawnedMain = true;
          return childStall;
        }
        const killer = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), unref: vi.fn(),
        });
        queueMicrotask(() => killer.emit('close', 0));
        return killer;
      });
      const emitStall = (event: object) => childStall.stdout.write(`${ JSON.stringify(event) }\n`);
      let stallPromptSent!: () => void;
      const waitStallPromptSent = new Promise<void>(resolve => { stallPromptSent = resolve });
      childStall.stdin.on('data', chunk => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const request = JSON.parse(line);
          queueMicrotask(() => {
            if (request.method === 'initialize') emitStall({ id: request.id, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
            if (request.method === 'session/new') emitStall({ id: request.id, result: { sessionId: 'acp-stall-1' } });
            if (request.method === 'session/prompt') stallPromptSent();
          });
        }
      });

      const stallState = { messages: [{ role: 'user', content: 'Stallable' }], metadata: { ...state.metadata } } as unknown as BaseThreadState;
      const stallRun = desktopChatTurn(() => new AntigravityService().chatStream(
        stallState.messages,
        { onToken: vi.fn() },
        { state: stallState },
      )).catch(err => err);
      await vi.advanceTimersByTimeAsync(0);
      await waitStallPromptSent;

      const stallSteer: any = { role: 'user', content: 'Keep after stall', metadata: {} };
      expect(injectSteer(stallState, stallSteer)).toBe(false);
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 30_000);
      await vi.advanceTimersByTimeAsync(10_000);
      const err = await stallRun;
      expect(err).toMatchObject({ faultKind: 'stall', cause: expect.objectContaining({ kind: 'stall' }) });
      expect(isPendingSteer(stallSteer)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prepares the CLI lease before container transport setup, reuses persistent sessions across turns, and revokes on lease prep failure', async() => {
    mocks.mcpRunning = true;
    const events: string[] = [];
    const prepareFailing = vi.fn(async() => {
      events.push('prepare-fail');
      throw new Error('guest lease write failed');
    });
    const revokeFailing = vi.fn();
    mocks.acquireContainerSession.mockReturnValueOnce({
      session: {
        id:              'broken-lease',
        url:             'http://host.sulla.internal:54005/mcp',
        header:          'Bearer broken-lease',
        prepareCliLease: prepareFailing,
        revoke:          revokeFailing,
      },
      persistent: true,
      reused:     false,
    });
    const failingTransport: ProviderExecutionTransport = {
      runtime:   'container',
      context:   vi.fn(async() => { events.push('context-should-not-run'); throw new Error('unexpected') }),
      spawn:     vi.fn(),
      terminate: vi.fn(),
      files:     { write: vi.fn() },
    };

    await expect(withProviderExecutionTransport(failingTransport, () =>
      desktopChatTurn(() => new AntigravityService().chatStream([{ role: 'user', content: 'Hello' }], { onToken: vi.fn() }, { state }))))
      .rejects.toThrow('guest lease write failed');
    expect(revokeFailing).toHaveBeenCalledOnce();
    expect(failingTransport.context).not.toHaveBeenCalled();
    expect(failingTransport.spawn).not.toHaveBeenCalled();

    // Persistent session across Turn 1 and Turn 2: prepareCliLease runs before transport.context on both turns and session is not revoked on clean exit.
    events.length = 0;
    const prepareOk = vi.fn(async() => { events.push('prepare') });
    const revokePersistent = vi.fn();
    const persistentSession = {
      id:              'stable-session-id',
      url:             'http://host.sulla.internal:54005/mcp',
      header:          'Bearer stable-session-id',
      prepareCliLease: prepareOk,
      revoke:          revokePersistent,
    };
    mocks.acquireContainerSession
      .mockReturnValueOnce({ session: persistentSession, persistent: true, reused: false })
      .mockReturnValueOnce({ session: persistentSession, persistent: true, reused: true });

    const makeTurnChild = (reply: string) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }) as any;
      const emit = (event: object) => child.stdout.write(`${ JSON.stringify(event) }\n`);
      child.stdin.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const request = JSON.parse(line);
          queueMicrotask(() => {
            if (request.method === 'initialize') emit({ id: 1, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
            if (request.method === 'session/new' || request.method === 'session/load') emit({ id: 2, result: { sessionId: 'container-session' } });
            if (request.method === 'session/prompt') {
              emit({ method: 'session/update', params: { sessionId: 'container-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
              emit({ id: 3, result: { stopReason: 'end_turn' } });
            }
          });
        }
      });
      child.stdin.on('end', () => child.emit('close', 0));
      return child;
    };

    const spawnMock = vi.fn()
      .mockReturnValueOnce(makeTurnChild('Turn 1 ok'))
      .mockReturnValueOnce(makeTurnChild('Turn 2 ok'));
    const contextMock = vi.fn(async(input: Parameters<ProviderExecutionTransport['context']>[0]) => {
      events.push(`context:${ input.toolSessionId }`);
      return {
        runtime:        'container' as const,
        provider:       'antigravity' as const,
        conversationId: input.conversationId,
        workspaceRoot:  '/workspace/sulla-agents/session-1',
        auth:           { kind: 'broker' as const, opaqueConfigRef: 'ref-1' },
        session:        {
          opaqueProviderConfigRef: 'ref-1',
          providerConfig:          { opaqueConfigRef: 'ref-1', baseUrl: 'http://sulla-host-relay:30124/_sulla/45000/scoped', environment: {} },
          opaqueToolConfigRef:     'tool-1',
          toolConfig:              { opaqueConfigRef: 'tool-1', mcpUrl: 'http://sulla-host-relay:30124/_sulla/54005/mcp', environment: { SULLA_MCP_SESSION_TOKEN: input.toolSessionId!, SULLA_TOOL_SESSION: input.toolSessionId! } },
        },
      };
    });
    const transport: ProviderExecutionTransport = {
      runtime:   'container',
      context:   contextMock,
      spawn:     spawnMock,
      terminate: vi.fn(),
      files:     { write: vi.fn() },
    };

    const first = await withProviderExecutionTransport(transport, () =>
      desktopChatTurn(() => new AntigravityService().chatStream([{ role: 'user', content: 'Turn 1' }], { onToken: vi.fn() }, { state })));
    const second = await withProviderExecutionTransport(transport, () =>
      desktopChatTurn(() => new AntigravityService().chatStream([{ role: 'user', content: 'Turn 2' }], { onToken: vi.fn() }, { state })));

    expect(first?.content).toBe('Turn 1 ok');
    expect(second?.content).toBe('Turn 2 ok');
    expect(events).toEqual([
      'prepare', 'context:stable-session-id',
      'prepare', 'context:stable-session-id',
    ]);
    expect(prepareOk).toHaveBeenCalledTimes(2);
    expect(revokePersistent).not.toHaveBeenCalled();
    expect(spawnMock.mock.calls[0][0].providerCommand.env).toMatchObject({ SULLA_TOOL_SESSION: 'stable-session-id' });
    expect(spawnMock.mock.calls[1][0].providerCommand.env).toMatchObject({ SULLA_TOOL_SESSION: 'stable-session-id' });
  });

  it('rejects directApiTurn requests even inside a live container without spawning agy', async() => {
    const spawn = vi.fn();
    const transport: ProviderExecutionTransport = {
      runtime:   'container',
      context:   vi.fn(),
      spawn,
      terminate: vi.fn(),
      files:     { write: vi.fn() },
    };
    const apiState = {
      metadata: { threadId: 'chat-1', wsChannel: 'sulla-desktop', desktopChatVisible: false, directApiTurn: true },
    } as unknown as BaseThreadState;

    await expect(withProviderExecutionTransport(transport, () =>
      desktopChatTurn(() => new AntigravityService().chatStream([{ role: 'user', content: 'Hi' }], { onToken: vi.fn() }, { state: apiState }))))
      .rejects.toThrow('requires an active Sulla Desktop chat or agent container');
    expect(spawn).not.toHaveBeenCalled();
  });
});
