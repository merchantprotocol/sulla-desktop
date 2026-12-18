// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Octokit } from '@octokit/rest';

import { usesContainerVaultAuthority, configuredVaultBrokerProvider } from '../../../vault-broker';
import { VaultBusyRetryPolicy } from '../../../vault-broker/VaultBusyRetryPolicy';
import { getIntegrationService } from '../../services/IntegrationService';

import { GitHubLogStreamFetcher } from './githubLogStreamFetcher';

import type { ToolExecutionContext } from '../executionContext';

function headersRecord(headers: HeadersInit | undefined): Record<string, string> {
  const normalized = new Headers(headers);
  normalized.delete('authorization');
  return Object.fromEntries(normalized.entries());
}

/** Octokit transport whose final outbound request and auth injection live in the vault. */
export async function createGitHubOctokit(ctx: ToolExecutionContext | undefined): Promise<Octokit> {
  const accountId = await getIntegrationService().getActiveAccountId('github');
  if (!usesContainerVaultAuthority()) {
    const token = await getIntegrationService().getIntegrationValue('github', 'token', accountId);
    if (!token?.value) throw new Error('GitHub is not connected in the vault');
    return new Octokit({ auth: token.value });
  }
  if (!ctx) throw new Error('GitHub vault routing requires a verified tool execution context');
  const broker = configuredVaultBrokerProvider.requireConfiguredCredentialBroker();
  const vaultBusyRetry = new VaultBusyRetryPolicy();
  const logStreams = new GitHubLogStreamFetcher();
  if (ctx.credential_scope?.integration_id !== 'github' || ctx.credential_scope.account_id !== accountId) {
    throw new Error('GitHub vault routing requires a signed credential scope for the active account');
  }

  return new Octokit({
    request: {
      fetch: async(url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const destination = typeof url === 'string' || url instanceof URL ? String(url) : url.url;
        const method = init?.method ?? (url instanceof Request ? url.method : 'GET');
        const headers = headersRecord(init?.headers ?? (url instanceof Request ? url.headers : undefined));
        const rawBody = init?.body;
        let body: unknown;
        if (typeof rawBody === 'string' && rawBody) {
          try { body = JSON.parse(rawBody) } catch { body = rawBody }
        }
        const request = broker.requestFor(ctx, {
          operation:    new URL(destination).pathname === '/graphql' ? 'github.graphql' : 'github.api',
          ref:          { integrationId: 'github', accountId },
          url:          destination,
          method,
          headers,
          body,
          injections:   [{ field: 'token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
          responseType: 'json',
        });
        const isActionsLogRequest = new URL(destination).pathname.match(/\/actions\/jobs\/\d+\/logs$/) !== null;
        if (isActionsLogRequest) {
          return logStreams.fetchLogStream(broker, request, init?.signal ?? undefined);
        }
        const signal = init?.signal ?? undefined;
        const result = await vaultBusyRetry.run(() => broker.execute(request, signal), signal);
        const isNullBodyStatus = result.status === 204 || result.status === 205 || result.status === 304;
        return new Response(isNullBodyStatus || result.body == null ? null : JSON.stringify(result.body), {
          status:  result.status,
          headers: result.headers,
        });
      },
    },
  });
}

/** Issue a trusted Desktop service context for non-tool GitHub consumers. */
export async function createGitHubServiceOctokit(agentId: string): Promise<Octokit> {
  if (!usesContainerVaultAuthority()) return createGitHubOctokit(undefined);
  const accountId = await getIntegrationService().getActiveAccountId('github');
  const ctx = await configuredVaultBrokerProvider.issueLocalBrokerContext({
    agentId,
    podId:          'desktop-main',
    credentialScope: { integration_id: 'github', account_id: accountId },
  });
  return createGitHubOctokit(ctx);
}
