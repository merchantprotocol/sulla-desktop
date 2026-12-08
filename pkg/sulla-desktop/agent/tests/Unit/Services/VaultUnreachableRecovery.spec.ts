// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { VaultHealthMonitor } from '../../../../vault-broker/vaultHealth';
import { VaultUnreachable } from '../../../languagemodels/failures';
import { VaultAvailabilityGate, VaultUnreachableRecovery } from '../../../languagemodels/vaultGate';

import type { VaultGate } from '../../../languagemodels/vaultGate';

const gate = (available: boolean): VaultGate => ({
  failureSince: () => undefined,
  waitUntilAvailable: vi.fn(async() => available),
});

afterEach(() => vi.useRealTimers());

describe('VaultUnreachableRecovery', () => {
  // risk: users lose an in-flight turn during a transient vault/runtime restart
  it('waits for vault availability, then replays the same primary operation once', async() => {
    const vault = gate(true);
    const replayPrimary = vi.fn(async() => 'recovered');

    await expect(new VaultUnreachableRecovery(vault).replayPrimary(new VaultUnreachable(), replayPrimary))
      .resolves.toBe('recovered');
    expect(vault.waitUntilAvailable).toHaveBeenCalledTimes(1);
    expect(replayPrimary).toHaveBeenCalledTimes(1);
  });

  it('keeps the primary replay alive through a ten-second transient vault outage', async() => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const probe = vi.fn(async() => Date.now() - startedAt >= 10_000 ? 'unlocked' as const : 'unreachable' as const);
    const gate = new VaultAvailabilityGate(new VaultHealthMonitor(), undefined, undefined, probe);
    const replay = vi.fn(async() => 'recovered');
    const run = new VaultUnreachableRecovery(gate).replayPrimary(new VaultUnreachable(), replay);
    const outcome = run.then(value => ({ value }), error => ({ error }));

    await vi.advanceTimersByTimeAsync(16_000);
    await expect(outcome).resolves.toEqual({ value: 'recovered' });
    expect(probe).toHaveBeenCalled();
    expect(replay).toHaveBeenCalledOnce();
  });

  // risk: users see a generic provider error instead of the actual vault outage
  it('surfaces a typed unavailable-vault error when the bounded wait times out', async() => {
    const vault = gate(false);
    const replayPrimary = vi.fn(async() => 'must not run');
    const failure = new VaultUnreachable();

    const error = await new VaultUnreachableRecovery(vault).replayPrimary(failure, replayPrimary).catch(error => error);

    expect(error).toBeInstanceOf(VaultUnreachable);
    expect(error).toMatchObject({ name: 'VaultUnavailableError' });
    expect(replayPrimary).not.toHaveBeenCalled();
  });

  // risk: replaying an uncertain CLI operation repeats an external side effect
  it('does not replay after the caller reports an uncertain side effect', async() => {
    const replayPrimary = vi.fn(async() => 'must not run');
    const failure = new VaultUnreachable();

    await expect(new VaultUnreachableRecovery(gate(true)).replayPrimary(failure, replayPrimary, undefined, true)).rejects.toBe(failure);
    expect(replayPrimary).not.toHaveBeenCalled();
  });
});
