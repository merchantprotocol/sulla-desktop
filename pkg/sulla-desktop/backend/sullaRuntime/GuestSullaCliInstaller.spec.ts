// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { GuestSullaCliInstaller, type GuestSullaCliPort } from './GuestSullaCliInstaller.js';

describe('GuestSullaCliInstaller', () => {
  let directory: string | undefined;
  afterEach(async() => {
    vi.useRealTimers();
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  // Story: Jonathon's scheduled workflow can use the run-scoped CLI without a CLI install failure blocking Desktop startup
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3827 review notes
  // Catches: a guest copy failure escaping the best-effort boundary or leaving a temporary executable behind
  it('returns false, logs, and cleans up when the guest copy fails', async() => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'guest-sulla-installer-'));
    const sourcePath = path.join(directory, 'sulla');
    await writeFile(sourcePath, '#!/bin/sh\n');
    const calls: string[][] = [];
    const guest: GuestSullaCliPort = {
      exec: async(...command) => { calls.push(command) },
      copyIn: async() => { throw new Error('synthetic disk full') },
    };
    const logger = { log: vi.fn(), error: vi.fn() };

    await expect(new GuestSullaCliInstaller({ sourcePath, guest, logger }).installBestEffort()).resolves.toBe(false);

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('continuing startup'), expect.any(Error));
    expect(calls.some(command => command[0] === 'rm' && command[1] === '-f')).toBe(true);
  });

  // Story: Jonathon's scheduled workflow startup remains bounded when the guest CLI install hangs
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3827 review notes
  // Catches: an unresponsive guest operation holding startup forever instead of resolving best-effort failure
  it('resolves false at the configured timeout', async() => {
    vi.useFakeTimers();
    directory = await mkdtemp(path.join(os.tmpdir(), 'guest-sulla-installer-'));
    const sourcePath = path.join(directory, 'sulla');
    await writeFile(sourcePath, '#!/bin/sh\n');
    const guest: GuestSullaCliPort = {
      exec: async() => await new Promise<void>(() => undefined),
      copyIn: async() => undefined,
    };
    const logger = { log: vi.fn(), error: vi.fn() };
    const installing = new GuestSullaCliInstaller({ sourcePath, guest, logger, timeoutMs: 25 }).installBestEffort();

    await vi.advanceTimersByTimeAsync(25);

    await expect(installing).resolves.toBe(false);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('continuing startup'), expect.objectContaining({ message: 'timed out after 25ms' }));
  });
});
