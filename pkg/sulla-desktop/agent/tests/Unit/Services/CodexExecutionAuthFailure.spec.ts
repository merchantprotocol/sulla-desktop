// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveCodexExecutionAuth } from '../../../languagemodels/codexExecutionAuth';
import { createGuestCodexBrokerLease } from '../../../languagemodels/codexGuestBrokerLease';
import { AuthExpired, Transient, VaultLocked } from '../../../languagemodels/failures';

const state = vi.hoisted(() => ({
  pending: undefined as { integrationId: string; accountId: string; values: Record<string, string> } | undefined,
  ensureInVault: vi.fn(async() => ({ accountId: 'codex-first-run' })),
}));

vi.mock('@pkg/vault-broker', () => ({ usesContainerVaultAuthority: () => true }));
vi.mock('@pkg/main/firstRun/pendingCredentials', () => ({ getPendingCredential: () => state.pending }));
vi.mock('../../../services/oauth/custody/FirstRunMemoryCustody', () => ({
  FirstRunMemoryCustody: class {
    ensureCodexAccountInVault() { return state.ensureInVault(); }
  },
}));
vi.mock('../../../util/codexAuthFile', () => ({ ensureCodexAuthFile: vi.fn(), extractChatgptAccountId: vi.fn() }));
vi.mock('../../../languagemodels/codexGuestBrokerLease', () => ({ createGuestCodexBrokerLease: vi.fn() }));
vi.mock('../../../languagemodels/codexPendingMemoryBridge', () => ({ createCodexPendingMemoryBridge: vi.fn() }));
afterEach(() => vi.resetAllMocks());
beforeEach(() => {
  state.pending = undefined;
  state.ensureInVault.mockReset().mockResolvedValue({ accountId: 'codex-first-run' });
});

function capabilityLease() {
  return {
    config: { environment: { CODEX_API_KEY: 'synthetic-vault-capability' }, codexConfigOverrides: [] },
    podId: 'synthetic-pod',
    revoke: vi.fn(),
    close: vi.fn(async() => undefined),
  } as any;
}

describe('Codex execution authentication failures', () => {
  it('does not label a broker network failure as expired sign-in or locked vault', async () => {
    vi.mocked(createGuestCodexBrokerLease).mockRejectedValueOnce(new Error('network connection reset'));
    const error = await resolveCodexExecutionAuth({ conversationId: 'synthetic-thread' }).catch(error => error);
    expect(error).toBeInstanceOf(Transient);
    expect(error).not.toBeInstanceOf(AuthExpired);
    expect(error).not.toBeInstanceOf(VaultLocked);
  });

  it('preserves authoritative expiry and vault-lock failures without disguising them', async () => {
    for (const error of [new AuthExpired('codex'), new VaultLocked('codex')]) {
      vi.mocked(createGuestCodexBrokerLease).mockRejectedValueOnce(error);
      await expect(resolveCodexExecutionAuth({ conversationId: 'synthetic-thread' })).rejects.toBe(error);
    }
  });

  it('promotes pending first-run custody before leasing and never passes its bearer into CLI auth', async() => {
    // risk: credential leak — the first-run bearer must never become a provider bridge or CLI credential
    state.pending = {
      integrationId: 'codex',
      accountId:     'codex-first-run',
      values:        { access_token: 'synthetic-codex-access-marker' },
    };
    vi.mocked(createGuestCodexBrokerLease).mockResolvedValueOnce(capabilityLease());

    const auth = await resolveCodexExecutionAuth({ conversationId: 'synthetic-thread' });

    expect(state.ensureInVault).toHaveBeenCalledOnce();
    expect(createGuestCodexBrokerLease).toHaveBeenCalledOnce();
    expect(auth.kind).toBe('container-broker-lease');
    expect(auth.environment).toEqual({ CODEX_API_KEY: 'synthetic-vault-capability' });
    expect(JSON.stringify(auth.environment)).not.toContain('synthetic-codex-access-marker');
    const { createCodexPendingMemoryBridge } = await import('../../../languagemodels/codexPendingMemoryBridge');
    expect(createCodexPendingMemoryBridge).not.toHaveBeenCalled();
  });

  it('fails closed on failed promotion without falling back to pending-token model transport', async() => {
    // risk: credential leak — failed vault custody must not send the bearer to the provider or CLI
    state.pending = {
      integrationId: 'codex',
      accountId:     'codex-first-run',
      values:        { access_token: 'synthetic-codex-access-marker' },
    };
    const locked = new VaultLocked('vault');
    state.ensureInVault.mockRejectedValueOnce(locked);

    await expect(resolveCodexExecutionAuth({ conversationId: 'synthetic-thread' })).rejects.toBe(locked);
    expect(createGuestCodexBrokerLease).not.toHaveBeenCalled();
    const { createCodexPendingMemoryBridge } = await import('../../../languagemodels/codexPendingMemoryBridge');
    expect(createCodexPendingMemoryBridge).not.toHaveBeenCalled();
  });
});
