// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { reconcileComposeService } from './sullaServiceReconcile';

describe('reconcileComposeService', () => {
  // risk: data loss — a failed start must not force-recreate a running vault
  it('does not force-recreate the vault when normal compose up fails', async() => {
    const run = vi.fn(async() => { throw new Error('synthetic compose failure'); });
    const log = { warn: vi.fn() };

    await expect(reconcileComposeService({ composeCommand: ['docker', 'compose'], service: 'sulla_vault', run, log }))
      .rejects.toThrow('synthetic compose failure');

    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith('docker', 'compose', 'up', '-d', '--no-deps', 'sulla_vault');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('will not force-recreate the vault'));
  });
});
