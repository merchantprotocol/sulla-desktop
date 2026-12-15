// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { VaultBrokerError } from '../../../../../vault-broker/VaultBrokerError';
import { VaultBusyRetryPolicy } from '../../../../../vault-broker/VaultBusyRetryPolicy';

describe('VaultBusyRetryPolicy', () => {
  // Story: Vault callers retry only the Vault's explicit typed pre-dispatch busy refusal
  // Asked: 2026-12-15 · Source: issue #3921
  // Catches: retrying arbitrary 503-shaped or message-shaped upstream failures
  it('retries an exact typed VAULT_BUSY refusal but not an untyped lookalike', async() => {
    const delay = vi.fn(async() => undefined);
    const policy = new VaultBusyRetryPolicy(delay);
    const typedOperation = vi.fn()
      .mockRejectedValueOnce(new VaultBrokerError('VAULT_BUSY', 'Vault is busy', 503))
      .mockResolvedValue('ok');

    await expect(policy.run(typedOperation)).resolves.toBe('ok');
    expect(typedOperation).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledTimes(1);

    const spoof = Object.assign(new Error('Vault is busy'), { code: 'VAULT_BUSY', status: 503 });
    const untypedOperation = vi.fn().mockRejectedValue(spoof);
    await expect(policy.run(untypedOperation)).rejects.toBe(spoof);
    expect(untypedOperation).toHaveBeenCalledTimes(1);
  });
});
