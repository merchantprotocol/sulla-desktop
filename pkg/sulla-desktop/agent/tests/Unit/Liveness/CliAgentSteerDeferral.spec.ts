// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import '../../Support/TestHomeEnv';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The CLI child and its remote kill helper; nothing reaches a real VM.
const children = vi.hoisted(() => ({ list: [] as any[] }));
const workerPrompt = vi.hoisted(() => ({ acknowledge: vi.fn(async() => {}) }));
vi.mock('child_process', async(importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { EventEmitter: Emitter } = await import('node:events');
  const { PassThrough: Pass } = await import('node:stream');
  return {
    ...actual,
    spawn: vi.fn(() => {
      const child = Object.assign(new Emitter(), {
        stdin: new Pass(), stdout: new Pass(), stderr: new Pass(), exitCode: null as number | null,
        kill: vi.fn(() => true), unref: vi.fn(),
      });
      // Kill helpers (every spawn after the CLI itself) finish at once.
      if (children.list.length > 0) queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0, null); child.emit('close', 0, null) });
      children.list.push(child);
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
vi.mock('../../../languagemodels/providerSessionStore', () => ({ providerSessionStore: { get: vi.fn(), set: vi.fn(), delete: vi.fn() } }));
vi.mock('../../../tools/agents/workerMessaging', () => ({ prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => ({ prompt, acknowledge: workerPrompt.acknowledge }) }));

import { createCursorAgentService } from '../../../languagemodels/CursorAgentService';
import { injectSteer, isPendingSteer } from '../../../utils/steerChannel';

beforeEach(() => { children.list.length = 0; vi.useFakeTimers() });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() });

describe('CLI agent "Send now" steer', () => {
  it('tells the human a mid-turn steer arrives after the current step, and leaves it pending for the next turn', async() => {
    // risk: a steer into a CLI without live input stays silently pending, so Send now looks like it did nothing
    const earlier: any = { role: 'user', content: 'sent before the turn', metadata: { steerPending: true } };
    const state: any = { messages: [{ role: 'user', content: 'Test only.' }, earlier], metadata: {} };
    const onActivity = vi.fn();
    const service = createCursorAgentService('auto') as any;
    const run = service.runCli(state.messages, { onActivity }, { conversationId: 'cli-steer-test', state }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(0);
    const proc = children.list[0];
    // A steer that is already part of this prompt is not "late".
    expect(onActivity).not.toHaveBeenCalled();

    // System steers (heartbeats, orchestrator messages) stay pending without showing a human-message notice.
    const systemSteer: any = { role: 'user', content: 'heartbeat', metadata: { inputSource: 'system' } };
    expect(injectSteer(state, systemSteer)).toBe(false);
    expect(isPendingSteer(systemSteer)).toBe(true);
    expect(onActivity).not.toHaveBeenCalled();

    const steer: any = { role: 'user', content: 'also check staging', metadata: {} };
    expect(injectSteer(state, steer)).toBe(false);
    expect(isPendingSteer(steer)).toBe(true);
    expect(onActivity).toHaveBeenCalledWith(expect.stringMatching(/after (its|the) current step/i));

    proc.stdout.write(JSON.stringify({ type: 'result', result: 'done' }) + '\n');
    proc.emit('exit', 0, null);
    proc.emit('close', 0, null);
    await run;

    onActivity.mockClear();
    const late: any = { role: 'user', content: 'after the turn', metadata: {} };
    injectSteer(state, late);
    expect(onActivity).not.toHaveBeenCalled();
  });
});
