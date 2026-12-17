// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

const { handlers, spawnMock } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  spawnMock: vi.fn(),
}));

vi.mock('child_process', () => ({ spawn: spawnMock }));
vi.mock('@pkg/main/ipcMain', () => ({
  getIpcMainProxy: () => ({
    handle: (channel: string, handler: (...args: any[]) => Promise<any>) => { handlers.set(channel, handler) },
  }),
}));
vi.mock('@pkg/utils/logging', () => ({
  default: { background: { log: () => undefined, warn: () => undefined, error: () => undefined } },
}));
vi.mock('@pkg/utils/paths', () => ({
  default: { sullaRuntime: '/synthetic/sulla-runtime' },
}));
vi.mock('@pkg/agent/languagemodels/credentials/ClaudeCredentialResolver', () => ({
  claudeCredentialResolver: {
    resolve: vi.fn(async() => ({ kind: 'api-key', apiKey: 'synthetic-api-key', baseUrl: 'https://fixture.invalid' })),
  },
}));
vi.mock('@pkg/agent/languagemodels/guestClaudeBridge', () => ({
  bindLeaseToProcess: () => undefined,
}));

import { initClaudeCodeTestEvents } from '@pkg/main/claudeCodeTest';

class SyntheticRuntimeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  constructor() {
    super();
    queueMicrotask(() => {
      this.stdout.write(`${ JSON.stringify({ type: 'result', result: 'ok' }) }\n`);
      this.stdout.end();
      this.stderr.end();
      this.emit('close', 0);
    });
  }
}

describe('Integrations Claude Code connection test in the Sulla VM', () => {
  afterEach(() => {
    handlers.clear();
    spawnMock.mockReset();
  });

  // Story: The Integrations Claude connection test runs inside the root Sulla VM with IS_SANDBOX=1 so Claude Code accepts --dangerously-skip-permissions instead of exiting 1
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / AC-1 & AC-6
  // Catches: claude-code:test launching Claude in the VM as root without IS_SANDBOX=1
  it('passes IS_SANDBOX=1 alongside --dangerously-skip-permissions in the guest command', async() => {
    spawnMock.mockImplementation(() => new SyntheticRuntimeProcess());
    initClaudeCodeTestEvents();

    const handler = handlers.get('claude-code:test');
    expect(handler).toBeTypeOf('function');

    const result = await handler!({ sender: { send: () => undefined } }, 'ping');

    expect(result).toMatchObject({ ok: true, exitCode: 0, text: 'ok' });
    expect(spawnMock).toHaveBeenCalledOnce();
    const [executable, args] = spawnMock.mock.calls[0] as [string, string[]];
    expect(executable).toBe('/synthetic/sulla-runtime');
    const innerCommand = args[args.length - 1];
    expect(innerCommand).toMatch(/(^|\s)IS_SANDBOX=1(\s|$)/);
    expect(innerCommand).toContain('--dangerously-skip-permissions');
  });
});
