// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ runCommand: vi.fn() }));
vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand: f.runCommand }));

describe('CLI provider status memory', () => {
  beforeEach(() => {
    vi.resetModules();
    f.runCommand.mockReset();
  });

  afterEach(() => vi.useRealTimers());

  // Story: Jonathon keeps every connected CLI provider selectable when one status check times out or the VM is busy
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, acceptance P5
  // Catches: a transient CLI probe replacing Codex's last confirmed installed status
  it('keeps a CLI provider installed after a later transient probe', async() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { clearProviderCliStatus, getCliStatus } = await import('../../../tools/models/shared');
    clearProviderCliStatus('codex');
    f.runCommand
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'codex 1.2.3', stderr: '' })
      .mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout] killed' });

    expect(await getCliStatus('codex')).toMatchObject({ installed: true, version: 'codex 1.2.3' });
    vi.advanceTimersByTime(45_001);
    expect(await getCliStatus('codex')).toMatchObject({ installed: true, version: 'codex 1.2.3' });
    expect(f.runCommand).toHaveBeenCalledTimes(2);
  });
});
