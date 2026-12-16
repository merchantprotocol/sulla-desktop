// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CliAgentService, type CliAgentSpec, writeCursorMcpPlugin } from '../../../languagemodels/CliAgentService';
import { createCursorAgentService } from '../../../languagemodels/CursorAgentService';

import type { RegisteredSession } from '@pkg/main/MCPServerHost';
import paths from '@pkg/utils/paths';

const spawned = vi.hoisted(() => ({
  calls: [] as { command: string; args: string[] }[],
  procs: [] as any[],
}));

const mcpHost = vi.hoisted(() => ({
  running:         true,
  registerSession: vi.fn(),
}));

vi.mock('child_process', async(importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { EventEmitter: Emitter } = await import('node:events');
  const { PassThrough: Pass } = await import('node:stream');
  return {
    ...actual,
    spawn: vi.fn((command: string, args: string[] = []) => {
      const child = Object.assign(new Emitter(), {
        stdin:    new Pass(),
        stdout:   new Pass(),
        stderr:   new Pass(),
        exitCode: null as number | null,
        kill:     vi.fn(() => true),
        unref:    vi.fn(),
      });
      spawned.calls.push({ command, args });
      spawned.procs.push(child);
      return child;
    }),
  };
});

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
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
vi.mock('@pkg/main/MCPServerHost', () => ({ getMCPServerHost: () => mcpHost }));
vi.mock('../../../languagemodels/providerSessionStore', () => ({ providerSessionStore: { get: vi.fn(), set: vi.fn(), delete: vi.fn() } }));
vi.mock('../../../tools/agents/workerMessaging', () => ({ prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => ({ prompt, acknowledge: vi.fn(async() => {}) }) }));
vi.mock('../../../usage/providerUsage', () => ({ recordCliUsage: vi.fn(async() => {}) }));

function deferred<T = void>() {
  let resolvePromise!: (value: T | PromiseLike<T>) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function makeState() {
  return { metadata: { threadId: 'thread-lease-test' } } as any;
}

function makeCustomService(overrides: Partial<CliAgentSpec> = {}) {
  return new CliAgentService({
    id:             'cursor',
    name:           'Test CLI',
    autoModel:      'auto',
    missingMessage: 'missing',
    contextWindow:  100_000,
    buildArgs:      () => ['test-cli'],
    parseEvent:     event => ({ text: event.text, terminal: event.terminal, modelRequestStarted: true }),
    ...overrides,
  }) as any;
}

describe('CliAgentService container CLI lease lifecycle', () => {
  beforeEach(() => {
    spawned.calls.length = 0;
    spawned.procs.length = 0;
    mcpHost.running = true;
    mcpHost.registerSession.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('awaits prepareCliLease before spawning the CLI process and exports SULLA_TOOL_SESSION', async() => {
    const lease = deferred<void>();
    const session: RegisteredSession = {
      id:              'sess-lease-order',
      url:             'http://host.sulla.internal:9999/mcp',
      header:          'Bearer sess-lease-order',
      revoke:          vi.fn(),
      prepareCliLease: vi.fn(() => lease.promise),
    };
    mcpHost.registerSession.mockReturnValue(session);

    const service = createCursorAgentService('auto') as any;
    const run = service.runCli(
      [{ role: 'user', content: 'Run tool' }],
      {},
      { conversationId: 'conv-lease-order', state: makeState() },
    );

    await flushMicrotasks();
    expect(session.prepareCliLease).toHaveBeenCalledOnce();
    expect(spawned.calls).toHaveLength(0);

    lease.resolve();
    await flushMicrotasks();
    expect(spawned.calls).toHaveLength(1);
    expect(spawned.calls[0].args.join(' ')).toContain("SULLA_TOOL_SESSION='sess-lease-order'");

    const proc = spawned.procs[0] as EventEmitter & { stdout: PassThrough };
    proc.stdout.write(JSON.stringify({ type: 'assistant', timestamp_ms: 1, message: { content: [{ type: 'text', text: 'ok' }] } }) + '\n');
    proc.stdout.write(JSON.stringify({ type: 'result', result: 'ok' }) + '\n');
    proc.emit('close', 0, null);

    const result = await run;
    expect(result.text).toBe('ok');
    expect(session.revoke).toHaveBeenCalled();
  });

  it('revokes mcpSession, skips spawn, leaks no MCP config, and does not retry when prepareCliLease rejects', async() => {
    const session: RegisteredSession = {
      id:              'sess-lease-reject',
      url:             'http://host.sulla.internal:9999/mcp',
      header:          'Bearer sess-lease-reject',
      revoke:          vi.fn(),
      prepareCliLease: vi.fn(() => Promise.reject(new Error('lease store offline'))),
    };
    mcpHost.registerSession.mockReturnValue(session);

    const service = createCursorAgentService('auto');
    await expect(service.chatStream(
      [{ role: 'user', content: 'Run tool' }],
      { onToken: vi.fn() },
      { conversationId: 'conv-lease-reject', state: makeState() },
    )).rejects.toThrow('lease store offline');

    expect(session.prepareCliLease).toHaveBeenCalledOnce();
    expect(spawned.calls).toHaveLength(0);
    expect(session.revoke).toHaveBeenCalledOnce();
    expect(fs.existsSync(path.join(paths.sullaConfig, 'mcp-configs', 'cursor-sess-lease-reject'))).toBe(false);
  });

  it('aborts promptly with AbortError, revokes mcpSession, and does not spawn when signal aborts while prepareCliLease is pending', async() => {
    const lease = deferred<void>();
    const session: RegisteredSession = {
      id:              'sess-lease-abort',
      url:             'http://host.sulla.internal:9999/mcp',
      header:          'Bearer sess-lease-abort',
      revoke:          vi.fn(),
      prepareCliLease: vi.fn(() => lease.promise),
    };
    mcpHost.registerSession.mockReturnValue(session);

    const controller = new AbortController();
    const service = createCursorAgentService('auto') as any;
    const run = service.runCli(
      [{ role: 'user', content: 'Run tool' }],
      {},
      { conversationId: 'conv-lease-abort', state: makeState(), signal: controller.signal },
    );

    await flushMicrotasks();
    expect(session.prepareCliLease).toHaveBeenCalledOnce();
    expect(spawned.calls).toHaveLength(0);

    controller.abort();

    const error = await run.catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AbortError');
    expect(spawned.calls).toHaveLength(0);
    expect(session.revoke).toHaveBeenCalledOnce();
    expect(fs.existsSync(path.join(paths.sullaConfig, 'mcp-configs', 'cursor-sess-lease-abort'))).toBe(false);

    // Settling the original lease promise afterwards must not spawn or trigger unhandled rejection.
    lease.reject(new Error('late lease error'));
    await flushMicrotasks();
    expect(spawned.calls).toHaveLength(0);
  });

  it('spawns and completes cleanly when prepareCliLease is undefined (non-container guest run)', async() => {
    const session: RegisteredSession = {
      id:     'sess-guest-run',
      url:    'http://host.sulla.internal:9999/mcp',
      header: 'Bearer sess-guest-run',
      revoke: vi.fn(),
    };
    mcpHost.registerSession.mockReturnValue(session);

    const service = createCursorAgentService('auto') as any;
    const run = service.runCli(
      [{ role: 'user', content: 'Run guest tool' }],
      {},
      { conversationId: 'conv-guest-run', state: makeState() },
    );

    await flushMicrotasks();
    expect(spawned.calls).toHaveLength(1);
    expect(spawned.calls[0].args.join(' ')).toContain("SULLA_TOOL_SESSION='sess-guest-run'");

    const proc = spawned.procs[0] as EventEmitter & { stdout: PassThrough };
    proc.stdout.write(JSON.stringify({ type: 'assistant', timestamp_ms: 1, message: { content: [{ type: 'text', text: 'guest ok' }] } }) + '\n');
    proc.stdout.write(JSON.stringify({ type: 'result', result: 'guest ok' }) + '\n');
    proc.emit('close', 0, null);

    const result = await run;
    expect(result.text).toBe('guest ok');
    expect(session.revoke).toHaveBeenCalled();
  });

  it('revokes mcpSession and cleans up MCP config if writeMcpConfig, buildArgs, or buildEnv throws before spawn', async() => {
    const writeErrSession: RegisteredSession = {
      id:              'sess-write-err',
      url:             'http://host.sulla.internal:9999/mcp',
      header:          'Bearer sess-write-err',
      revoke:          vi.fn(),
      prepareCliLease: vi.fn(async() => {}),
    };
    mcpHost.registerSession.mockReturnValueOnce(writeErrSession);
    const writeErrService = makeCustomService({
      writeMcpConfig: () => { throw new Error('disk full') },
    });
    await expect(writeErrService.runCli(
      [{ role: 'user', content: 'Test' }],
      {},
      { conversationId: 'conv-write-err', state: makeState() },
    )).rejects.toThrow('disk full');
    expect(writeErrSession.revoke).toHaveBeenCalledOnce();
    expect(spawned.calls).toHaveLength(0);

    const argsErrSession: RegisteredSession = {
      id:              'sess-args-err',
      url:             'http://host.sulla.internal:9999/mcp',
      header:          'Bearer sess-args-err',
      revoke:          vi.fn(),
      prepareCliLease: vi.fn(async() => {}),
    };
    mcpHost.registerSession.mockReturnValueOnce(argsErrSession);
    const argsConfigDir = path.join(paths.sullaConfig, 'mcp-configs', 'cursor-sess-args-err');
    const argsErrService = makeCustomService({
      writeMcpConfig: writeCursorMcpPlugin,
      buildArgs:      () => { throw new Error('bad args') },
    });
    await expect(argsErrService.runCli(
      [{ role: 'user', content: 'Test' }],
      {},
      { conversationId: 'conv-args-err', state: makeState() },
    )).rejects.toThrow('bad args');
    expect(argsErrSession.revoke).toHaveBeenCalledOnce();
    expect(fs.existsSync(argsConfigDir)).toBe(false);
    expect(spawned.calls).toHaveLength(0);

    const envErrSession: RegisteredSession = {
      id:              'sess-env-err',
      url:             'http://host.sulla.internal:9999/mcp',
      header:          'Bearer sess-env-err',
      revoke:          vi.fn(),
      prepareCliLease: vi.fn(async() => {}),
    };
    mcpHost.registerSession.mockReturnValueOnce(envErrSession);
    const envConfigDir = path.join(paths.sullaConfig, 'mcp-configs', 'cursor-sess-env-err');
    const envErrService = makeCustomService({
      writeMcpConfig: writeCursorMcpPlugin,
      buildEnv:       () => { throw new Error('bad env') },
    });
    await expect(envErrService.runCli(
      [{ role: 'user', content: 'Test' }],
      {},
      { conversationId: 'conv-env-err', state: makeState() },
    )).rejects.toThrow('bad env');
    expect(envErrSession.revoke).toHaveBeenCalledOnce();
    expect(fs.existsSync(envConfigDir)).toBe(false);
    expect(spawned.calls).toHaveLength(0);
  });
});
