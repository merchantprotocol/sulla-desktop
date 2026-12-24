// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ runCommand: vi.fn() }));

vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand: f.runCommand }));
vi.mock('../../../languagemodels/antigravityCliConfig', () => ({
  antigravityGuestCommand: (args: string) => `agy ${ args }`,
}));

describe('Antigravity last-known-good status', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Story: Jonathon keeps Google Antigravity selectable when one status probe times out or the VM is busy
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, acceptance P5
  // Catches: a transient Antigravity probe replacing its last confirmed signed-in status
  it('keeps the last confirmed sign-in after a later timeout', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.resetModules();
    const { getCliStatus } = await import('../../../tools/models/shared');

    f.runCommand
      .mockResolvedValueOnce({ exitCode: 0, stdout: '1.5.29', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '--input-format --output-format', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'gemini-4-neon\n', stderr: '' })
      .mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout] killed' });

    expect(await getCliStatus('antigravity')).toMatchObject({ installed: true, authenticated: true });
    vi.advanceTimersByTime(45_001);
    expect(await getCliStatus('antigravity')).toMatchObject({ installed: true, authenticated: true });
    expect(f.runCommand).toHaveBeenCalledTimes(4);
  });
});
