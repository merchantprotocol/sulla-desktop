// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AntigravityService } from '../../../languagemodels/AntigravityService';
import { ensureGuestCli } from '@pkg/backend/guestClis';

import type { BaseThreadState } from '../../../nodes/Graph';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), getSession: vi.fn(), setSession: vi.fn() }));

vi.mock('child_process', async(importOriginal) => ({ ...await importOriginal<object>(), spawn: mocks.spawn }));
vi.mock('@pkg/utils/logging', () => ({ default: new Proxy({}, { get: (_target, topic) => typeof topic === 'string' ? console : undefined }) }));
vi.mock('../../../languagemodels/providerSessionStore', () => ({
  providerSessionStore: { get: mocks.getSession, set: mocks.setSession },
}));
vi.mock('../../../tools/agents/workerMessaging', () => ({ prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => Promise.resolve(prompt) }));
vi.mock('../../../usage/providerUsage', () => ({ recordCliUsage: () => Promise.resolve() }));

const state = { metadata: { threadId: 'chat-1', wsChannel: 'sulla-desktop' } } as BaseThreadState;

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
    mocks.setSession.mockResolvedValue(undefined);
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

    const first = await service.chatStream([{ role: 'user', content: 'Say hello' }], { onToken }, { state });

    const args = mocks.spawn.mock.calls[0][1];
    expect(args.slice(0, 4)).toEqual(['exec', '--', 'sh', '-c']);
    expect(args[4]).toContain("'agy' '--input-format' 'stream-json' '--output-format' 'stream-json' '--sandbox'");
    expect(args[4]).not.toContain('export HOME=');
    expect(JSON.parse(input.join(''))).toEqual({ event: 'user', message: { content: 'User:\nSay hello' } });
    expect(first?.content).toBe('Hello world');
    expect(onToken.mock.calls).toEqual([['Hello'], [' world']]);
    expect(mocks.setSession).toHaveBeenCalledWith('antigravity_session:chat-1', 'agy-session');

    queueProcess([{ event: 'result', result: { status: 'SUCCESS', response: 'Still here' } }]);
    const second = await service.chatStream([{ role: 'user', content: 'Continue' }], { onToken }, { state });

    expect(second?.content).toBe('Still here');
    expect(mocks.spawn.mock.calls[1][1][4]).toContain("'--conversation' 'agy-session'");
  });

  it('rejects a stream outside a desktop agent conversation without launching the CLI', async() => {
    const service = new AntigravityService();

    await expect(service.chatStream([{ role: 'user', content: 'Hello' }], { onToken: vi.fn() })).rejects.toThrow('available in Sulla Desktop chat');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('does not replay a failed turn after a tool action', async() => {
    queueProcess([
      { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'write_to_file', step_index: 1, state: 'DONE' } },
      { event: 'result', result: { status: 'ERROR', error: 'Connection closed' } },
    ], 1);
    const service = new AntigravityService();

    await expect(service.chatStream([{ role: 'user', content: 'Draft a file' }], { onToken: vi.fn() }, { state })).rejects.toMatchObject({ unsafeToFallback: true });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });
});
