// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubLogStreamFetcher } from '../../../tools/github/githubLogStreamFetcher';
import { LocalVaultBrokerClient } from '../../../../vault-broker';

describe('GitHub Actions log redirect handling', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns the log body when the brokered job-log redirect crosses hosts, without pinning or forwarding auth to the blob host', async() => {
    // risk: availability and credential disclosure — the local Vault pin must not be applied to blob storage, and GitHub auth must stay at GitHub.
    const location = 'https://productionresultssa1.blob.core.windows.net/run/job?sig=synthetic';
    const vaultFetch = vi.fn(async(_input: string, init?: RequestInit) => {
      // Modeling the pinned local-vault fetch: default redirect following would try the blob host with the Vault pin.
      if (init?.redirect !== 'manual') throw new Error('Vault TLS certificate pin verification failed');
      return new Response(null, { status: 302, headers: { location } });
    });
    const blobFetch = vi.fn(async(url: URL, init?: RequestInit) => {
      expect(url.href).toBe(location);
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      return new Response('synthetic job log: assertion failed', { status: 200 });
    });
    const broker = new LocalVaultBrokerClient(
      'https://127.0.0.1:30135',
      { serviceId: 'sulla-tools', serviceToken: 'synthetic-vault-token' },
      vi.fn(async() => Response.json({})),
      vaultFetch,
    );
    const request = {
      claims: { sub: 'synthetic-user', agent_id: 'synthetic-agent', pod_id: 'synthetic-pod' },
      operation: 'github.api',
      ref: { integrationId: 'github', accountId: 'synthetic-account' },
      url: 'https://api.github.com/repos/example/repo/actions/jobs/148038255593/logs',
      method: 'GET',
      injections: [{ field: 'token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
      responseType: 'stream',
    } as Parameters<LocalVaultBrokerClient['executeStream']>[0];

    const response = await new GitHubLogStreamFetcher(blobFetch).fetchLogStream(broker, request, undefined);

    expect(await response.text()).toContain('synthetic job log: assertion failed');
    expect(vaultFetch).toHaveBeenCalledOnce();
    expect(vaultFetch.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
    expect(blobFetch).toHaveBeenCalledOnce();
  });

  it('follows a signed GitHub blob redirect without forwarding authorization', async() => {
    // risk: credential disclosure — signed log URLs must never receive GitHub auth.
    const broker = {
      executeStream: vi.fn(async() => new Response(null, {
        status: 302,
        headers: { location: 'https://logs.blob.core.windows.net/run/job?sig=secret' },
      })),
    };
    const signedFetch = vi.fn(async(_url: URL, init?: RequestInit) => {
      expect(init?.headers).toBeUndefined();
      return new Response('##[error] assertion failed', { status: 200 });
    });
    vi.stubGlobal('fetch', signedFetch);

    const response = await new GitHubLogStreamFetcher().fetchLogStream(broker as never, {} as never, undefined);

    expect(await response.text()).toContain('assertion failed');
    expect(signedFetch).toHaveBeenCalledOnce();
  });

  it('rejects a redirect to a host outside the GitHub log allow-list', async() => {
    // risk: SSRF — a broker redirect must not turn CI log reads into arbitrary fetches.
    const broker = {
      executeStream: vi.fn(async() => new Response(null, {
        status: 302,
        headers: { location: 'https://attacker.example/log.txt' },
      })),
    };
    const signedFetch = vi.fn();
    vi.stubGlobal('fetch', signedFetch);

    await expect(new GitHubLogStreamFetcher().fetchLogStream(broker as never, {} as never, undefined))
      .rejects.toThrow('not allow-listed');
    expect(signedFetch).not.toHaveBeenCalled();
  });
});
