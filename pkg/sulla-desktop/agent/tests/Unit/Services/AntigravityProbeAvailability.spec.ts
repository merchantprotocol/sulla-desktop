// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  runCommand: vi.fn(),
  providers:  [] as any[],
}));

vi.mock('../../../tools/util/CommandRunner', () => ({
  runCommand: f.runCommand,
}));

vi.mock('../../../languagemodels/antigravityProfile', () => ({
  antigravityProfileAccountId: vi.fn(async () => 'antigravity-profile-1'),
  antigravityGuestCommand:     (args: string) => `agy ${ args }`,
}));

vi.mock('../../../languagemodels/modelRouter', () => ({
  modelRouter: {
    providerInfo:          vi.fn(async () => f.providers),
    getEditableState:      vi.fn(async () => ({ neverUse: [] })),
    workerLaunchCandidates: vi.fn(async (c: any[]) => c),
  },
}));

import { clearAntigravityStatus, getCliStatus, isTransientCliProbeFailure } from '../../../tools/models/shared';
import { WorkerModelRoutingService } from '../../../services/WorkerModelRouting';
import { AccountAuthorityUnavailable } from '../../../services/WorkerModelRoutingPolicy';
import { InfrastructureFailure } from '../../../languagemodels/providerRecovery';
import { WorkerCatalogUnavailable, type WorkerModelRoute } from '../../../languagemodels/workerModelBindings';

const agyCandidate = { provider: 'antigravity', model: 'gemini-4-neon' };
const agyRoute = (): WorkerModelRoute => ({
  version:     1,
  slug:        'account-manager',
  agentId:     'agent-po',
  revision:    1,
  selected:    0,
  candidates:  [agyCandidate],
  connections: { antigravity: 'antigravity-profile-1' },
});

describe('Antigravity CLI probe transient timeout handling', () => {
  beforeEach(() => {
    clearAntigravityStatus();
    f.runCommand.mockReset();
    f.providers = [{
      id:           'antigravity',
      name:         'Google Antigravity',
      connected:    true,
      accessMethod: 'subscription-cli',
      local:        false,
      subscription: true,
      status:       'ready',
      coolingUntil: null,
      lastError:    null,
      models:       [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
    }];
  });

  it('distinguishes transient VM timeouts from real non-zero sign-out failures', () => {
    expect(isTransientCliProbeFailure({ exitCode: -1, stdout: '', stderr: '[timeout] Command timed out after 10000 ms (killed).' })).toBe(true);
    expect(isTransientCliProbeFailure({ exitCode: 1, stdout: '', stderr: 'limactl: guest agent unavailable' })).toBe(true);
    expect(isTransientCliProbeFailure({ exitCode: 1, stdout: '', stderr: 'Not signed in. Run agy login.' })).toBe(false);
    expect(isTransientCliProbeFailure({ exitCode: 0, stdout: '1.5.29', stderr: '' })).toBe(false);
  });

  it('marks timeouts at --version, --help, and models as unavailable without poisoning the cache', async () => {
    // 1. Timeout on --version
    f.runCommand.mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout] killed' });
    expect(await getCliStatus('antigravity')).toMatchObject({ installed: false, unavailable: true });

    // 2. Timeout on --help
    f.runCommand
      .mockResolvedValueOnce({ exitCode: 0, stdout: '1.5.29', stderr: '' })
      .mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout] killed' });
    expect(await getCliStatus('antigravity')).toMatchObject({ installed: true, authenticated: false, unavailable: true });

    // 3. Timeout on models
    f.runCommand
      .mockResolvedValueOnce({ exitCode: 0, stdout: '1.5.29', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '--input-format --output-format', stderr: '' })
      .mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout] killed' });
    expect(await getCliStatus('antigravity')).toMatchObject({ installed: true, authenticated: false, unavailable: true });

    // 4. Subsequent healthy probe succeeds cleanly (no poisoned cache)
    f.runCommand
      .mockResolvedValueOnce({ exitCode: 0, stdout: '1.5.29', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '--input-format --output-format', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'gemini-4-neon\n', stderr: '' });
    expect(await getCliStatus('antigravity')).toMatchObject({ installed: true, authenticated: true });
  });

  it('waits and retries through a transient Antigravity 10s probe timeout instead of throwing an account mismatch', async () => {
    // Attempt 1: agy models times out (exitCode -1) -> AccountAuthorityUnavailable -> WorkerCatalogUnavailable retry
    // Attempt 2: agy succeeds -> route resolves cleanly
    f.runCommand
      .mockResolvedValueOnce({ exitCode: 0, stdout: '1.5.29', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '--input-format --output-format', stderr: '' })
      .mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout] Command timed out after 10000 ms (killed).' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '1.5.29', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '--input-format --output-format', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'gemini-4-neon\n', stderr: '' });

    const routing = new WorkerModelRoutingService({ budgetMs: 1_000, pollMs: 1 });
    expect(await routing.resolveRoute(agyRoute())).toEqual([agyCandidate]);
  });

  it('throws AccountAuthorityUnavailable on timeout and still refuses confirmed sign-out promptly', async () => {
    const routing = new WorkerModelRoutingService({ budgetMs: 1_000, pollMs: 1 });

    // Transient timeout surfaces AccountAuthorityUnavailable directly from subscriptionConnections
    f.runCommand.mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout]' });
    await expect(routing.subscriptionConnections([agyCandidate])).rejects.toBeInstanceOf(AccountAuthorityUnavailable);

    // Genuine non-transient sign-out still fails promptly as confirmed refusal (no retry hang)
    clearAntigravityStatus();
    f.runCommand
      .mockResolvedValueOnce({ exitCode: 0, stdout: '1.5.29', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '--input-format --output-format', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'Unauthenticated: sign in required' });

    const err = await routing.resolveRoute(agyRoute()).then(() => null, e => e);
    expect(err).toBeInstanceOf(InfrastructureFailure);
    expect(err).not.toBeInstanceOf(WorkerCatalogUnavailable);
    expect((err as Error).message).toContain('No configured worker subscription still matches its approved account');
  });
});
