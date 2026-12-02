// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { AgentContainerPreparationTimeout, AgentContainerPreStart, type GuestCommandRunner } from '../../../services/AgentContainerPreStart';

const containerId = 'a'.repeat(64);
const replacementId = 'b'.repeat(64);

describe('AgentContainerPreStart', () => {
  // risk: Files actor publication — aborting guestExec is not proof the guest stopped, so a late command must be fenced by exact ID and attempt.
  it('times out a hung Files registration, fences late publication, and leaves a replacement actor untouched', async() => {
    const actors = new Map<string, string>([[replacementId, 'replacement-actor']]);
    const revoked = new Set<string>();
    let finishLateRegistration!: () => void;
    const runGuestExec: GuestCommandRunner = vi.fn(async(args) => {
      if (args[3] === 'sulla-files-actor-register') {
        const [, , , , id, attempt, payload] = args;
        return await new Promise(resolve => {
          finishLateRegistration = () => {
            if (!revoked.has(`${ id }:${ attempt }`)) actors.set(id, Buffer.from(payload, 'base64').toString());
            resolve({ stdout: '', stderr: '' });
          };
        });
      }
      if (args[3] === 'sulla-files-actor-fence') {
        revoked.add(`${ args[4] }:${ args[5] }`);
        actors.delete(args[4]);
      }
      return { stdout: '', stderr: '' };
    });
    const preparation = new AgentContainerPreStart(runGuestExec, 15, 15);

    await expect(preparation.prepare(containerId, 'agent', 'job', 'attempt-1'))
      .rejects.toBeInstanceOf(AgentContainerPreparationTimeout);
    expect(revoked.has(`${ containerId }:attempt-1`)).toBe(true);
    finishLateRegistration();
    await Promise.resolve();

    expect(actors.has(containerId)).toBe(false);
    expect(actors.get(replacementId)).toBe('replacement-actor');
    const registration = (runGuestExec as ReturnType<typeof vi.fn>).mock.calls[0][0] as string[];
    expect(registration[2]).toContain('.revoked-$id-$attempt');
    expect(registration[2]).toContain('flock');
    expect((runGuestExec as ReturnType<typeof vi.fn>).mock.calls.some(([args]) => (args as string[]).includes('--attach'))).toBe(false);
  });

  // risk: launch isolation — cancellation must settle promptly and clean only the immutable ID it registered.
  it('preserves caller cancellation during a hung Files registration and drains via the exact-ID fence', async() => {
    const commands: string[][] = [];
    const runGuestExec: GuestCommandRunner = vi.fn(async(args) => {
      commands.push(args);
      if (args[3] === 'sulla-files-actor-register') return await new Promise(() => {});
      return { stdout: '', stderr: '' };
    });
    const preparation = new AgentContainerPreStart(runGuestExec, 5_000, 15);
    const abort = new AbortController();
    const pending = preparation.prepare(containerId, 'agent', 'job', 'attempt-2', abort.signal);
    abort.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(commands.some(args => args[3] === 'sulla-files-actor-fence' && args[4] === containerId && args[5] === 'attempt-2')).toBe(true);
    expect(commands.some(args => args[0] === 'docker' && args[1] === 'network' && args[2] === 'connect')).toBe(false);
  });

  // risk: network attachment — fallback inspect must use the immutable ID and share one timeout with retries.
  it('does not swallow a hung network fallback inspect or retry outside the shared deadline', async() => {
    const commands: string[][] = [];
    const runGuestExec: GuestCommandRunner = vi.fn(async(args) => {
      commands.push(args);
      if (args[3] === 'sulla-files-actor-register') return { stdout: '', stderr: '' };
      if (args[0] === 'docker' && args[1] === 'network' && args[2] === 'connect') throw new Error('connect response was lost');
      if (args[0] === 'docker' && args[1] === 'inspect') return await new Promise(() => {});
      return { stdout: '', stderr: '' };
    });
    const preparation = new AgentContainerPreStart(runGuestExec, 15, 15);

    await expect(preparation.prepare(containerId, 'agent', 'job', 'attempt-3'))
      .rejects.toBeInstanceOf(AgentContainerPreparationTimeout);
    const inspection = commands.find(args => args[0] === 'docker' && args[1] === 'inspect');
    expect(inspection).toContain(containerId);
    expect(commands.filter(args => args[0] === 'docker' && args[1] === 'network' && args[2] === 'connect')).toHaveLength(1);
    expect(commands.some(args => args[3] === 'sulla-files-actor-fence' && args[4] === containerId && args[5] === 'attempt-3')).toBe(true);
  });

  // risk: network recovery — a transient ordinary inspect error must still permit bounded retries, while timeout/cancel remain terminal.
  it('retries a failed fallback inspect within the shared preparation budget', async() => {
    vi.useFakeTimers();
    try {
      let connects = 0;
      const runGuestExec: GuestCommandRunner = vi.fn(async(args) => {
        if (args[3] === 'sulla-files-actor-register') return { stdout: '', stderr: '' };
        if (args[0] === 'docker' && args[1] === 'network' && args[2] === 'connect') {
          if (++connects === 1) throw new Error('connect response was lost');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'docker' && args[1] === 'inspect') throw new Error('temporary inspect failure');
        return { stdout: '', stderr: '' };
      });
      const preparation = new AgentContainerPreStart(runGuestExec, 5_000, 15);
      const pending = preparation.prepare(containerId, 'agent', 'job', 'attempt-4');
      const pendingResult = pending.then(value => ({ value }), error => ({ error }));

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pendingResult).resolves.toEqual({ value: undefined });
      expect(connects).toBe(2);
    } finally { vi.useRealTimers(); }
  });
});
