// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { BrokerStreamResponseHandler } from '../../../../../vault-broker/BrokerStreamResponseHandler';

describe('BrokerStreamResponseHandler', () => {
  // Story: An upstream provider cannot impersonate a trusted Vault admission refusal
  // Asked: 2026-12-15 · Source: issue #3921 follow-up review
  // Catches: treating an upstream-spoofed x-sulla-vault-error header as a local typed denial
  it('streams an upstream 503 even when it spoofs the reserved Vault error header', async() => {
    const upstream = new Response('provider overloaded', {
      status: 503,
      headers: { 'x-sulla-vault-error': 'VAULT_BUSY' },
    });
    const rejectVaultDenial = vi.fn(async() => { throw new Error('treated spoof as Vault denial'); });
    const handler = new BrokerStreamResponseHandler(vi.fn(async() => upstream), rejectVaultDenial);

    await expect(handler.execute({ responseType: 'binary-stream' } as any)).resolves.toBe(upstream);
    expect(rejectVaultDenial).not.toHaveBeenCalled();
  });
});
