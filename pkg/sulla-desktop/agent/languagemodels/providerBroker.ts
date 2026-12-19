// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { usesContainerVaultAuthority, configuredVaultBrokerProvider } from '../../vault-broker';
import { VaultBusyRetryPolicy } from '../../vault-broker/VaultBusyRetryPolicy';
import { getIntegrationService } from '../services/IntegrationService';
import { providerFailureFromHttp } from './failures';
import { assertWorkerSubscription } from './workerSubscriptionGuard';

import type { BrokerInjection } from '../../vault-broker';
import type { BaseThreadState } from '../nodes/Graph';
import type { ToolExecutionContext } from '../tools/executionContext';

export interface ProviderRuntimeConfig {
  accountId: string;
  values:    Record<string, string>;
}

export async function loadProviderRuntimeConfig(providerId: string, accountId?: string): Promise<ProviderRuntimeConfig> {
  const integrationService = getIntegrationService();
  const resolvedAccountId = accountId ?? await integrationService.getActiveAccountId(providerId);
  const values = usesContainerVaultAuthority()
    ? await integrationService.getMetadataValues(providerId, resolvedAccountId)
    : await integrationService.getFormValues(providerId, resolvedAccountId);
  return {
    accountId: resolvedAccountId,
    values:    Object.fromEntries(values.map(value => [value.property, value.value])),
  };
}

/**
 * Issue an ephemeral broker context at the trusted graph boundary. The vault
 * sees the real graph identity and an exact provider/account scope; callers
 * cannot supply or widen either value through model options.
 */
export async function issueProviderExecutionContext(
  state: BaseThreadState,
  providerId: string,
  accountId: string,
): Promise<ToolExecutionContext> {
  const metadata = state.metadata as Record<string, any>;
  const agentId = String(metadata.agentId ?? metadata.wsChannel ?? '').trim();
  const threadId = String(metadata.threadId ?? '').trim();
  if (!agentId || !threadId) throw new Error('provider.inference requires trusted graph identity');

  return configuredVaultBrokerProvider.issueLocalBrokerContext({
    agentId,
    podId:               String(metadata.podId ?? `desktop:${ threadId }`),
    credentialScope:     { integration_id: providerId, account_id: accountId },
    threadId,
    jobId:               typeof metadata.jobId === 'string' ? metadata.jobId : undefined,
    workflowExecutionId: typeof metadata.workflowExecutionId === 'string' ? metadata.workflowExecutionId : undefined,
    orgId:               typeof metadata.orgId === 'string' ? metadata.orgId : undefined,
    signal:              metadata.options?.abort?.signal,
  });
}

/** Issue a scoped identity for trusted main-process model work outside a graph. */
export async function issueServiceProviderExecutionContext(
  serviceId: string,
  providerId: string,
  accountId: string,
  signal?: AbortSignal,
): Promise<ToolExecutionContext> {
  if (!serviceId.trim()) throw new Error('provider.inference requires a trusted service identity');
  return configuredVaultBrokerProvider.issueLocalBrokerContext({
    agentId:         serviceId,
    podId:           'desktop-main',
    credentialScope: { integration_id: providerId, account_id: accountId },
    signal,
  });
}

interface ProviderFetchOptions {
  streaming:     boolean;
  /** Let adapters inspect HTTP bodies for protocol fallback and credential renewal. */
  preserveHttpErrors?: boolean;
  injections?:   BrokerInjection[];
  operation?:    'provider.inference' | 'provider.discovery' | 'provider.audio';
  responseType?: 'json' | 'stream' | 'binary-stream' | 'base64';
  /** Trusted graph state and resolved service route for exact worker-map enforcement. */
  state?: BaseThreadState;
  model?: string;
  authMode?: 'api-key'|'oauth';
}

export async function providerFetch(
  providerId: string,
  url: string,
  init: RequestInit,
  ctx: ToolExecutionContext | undefined,
  options: ProviderFetchOptions,
): Promise<Response> {
  const checked = (response: Response): Response => {
    if (!response.ok && !options.preserveHttpErrors) throw providerFailureFromHttp(providerId, response.status);
    return response;
  };
  const meta = options.state?.metadata as any;
  const workerRoute = !meta?.workerModelChatOverride && meta?.workerModelRoute;
  const grokOverride = !meta?.workerModelChatOverride && meta?.modelOverride?.provider === 'grok' ? meta.modelOverride : undefined;
  if (providerId === 'grok' && (workerRoute || grokOverride)) {
    const scope = ctx?.credential_scope;
    let requestedModel: string | undefined;
    if (typeof init.body === 'string') {
      try {
        const body = JSON.parse(init.body);
        requestedModel = typeof body?.model === 'string' ? body.model : undefined;
      } catch { /* malformed payload fails closed below */ }
    }
    const expectedModel = grokOverride?.model ?? workerRoute?.candidates?.[workerRoute.selected]?.model;
    if (!requestedModel || requestedModel !== expectedModel || (options.model && requestedModel !== options.model)) {
      throw new Error(grokOverride ? 'The Grok request model does not match its launch override.' : 'The Grok request model does not match its mapped worker model.');
    }
    assertWorkerSubscription(options.state, providerId, scope?.integration_id ?? '', scope?.account_id ?? '', options.authMode, { model: requestedModel, url });
  }
  if (['lm-studio', 'local-server'].includes(providerId)) {
    const target = new URL(url);
    const host = target.hostname.toLowerCase();
    const privateLan = /^10\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host);
    if (target.protocol !== 'http:' || !(['localhost', '127.0.0.1', '::1', 'host.sulla.internal'].includes(host) || privateLan)) {
      throw new Error(`${ providerId } only allows HTTP connections to localhost, host.sulla.internal, or a private LAN address`);
    }
    return checked(await fetch(url, init));
  }
  if (!usesContainerVaultAuthority() || providerId === 'ollama') return checked(await fetch(url, init));
  // During first run the verified key can briefly live only in main-process
  // memory while the encrypted container vault starts. Use it for the first
  // chat rather than showing a false disconnected state; the pending entry is
  // zeroed as soon as the vault accepts it.
  try {
    const { getPendingCredential } = await import('../../main/firstRun/pendingCredentials');
    const queued = getPendingCredential(providerId);
    if (queued?.values.api_key && (!queued.accountId || queued.accountId === ctx?.credential_scope?.account_id)) return checked(await fetch(url, init));
  } catch { /* pending credentials exist only in the main process */ }
  if (!ctx) throw new Error('provider.inference requires a verified execution context');

  const scope = ctx.credential_scope;
  if (scope?.integration_id !== providerId || !scope.account_id) {
    throw new Error('provider.inference requires a signed credential scope for the selected provider account');
  }

  const headers = new Headers(init.headers);
  headers.delete('authorization');
  headers.delete('x-api-key');
  headers.delete('api-key');
  const rawBody = typeof init.body === 'string' ? init.body : undefined;
  let body: unknown = rawBody;
  if (rawBody) {
    try { body = JSON.parse(rawBody) } catch { /* provider body is text */ }
  }

  const broker = configuredVaultBrokerProvider.requireConfiguredCredentialBroker();
  const request = broker.requestFor(ctx, {
    operation:    options.operation ?? 'provider.inference',
    ref:          { integrationId: providerId, accountId: scope.account_id },
    url,
    method:       init.method ?? 'POST',
    headers:      Object.fromEntries(headers.entries()),
    body,
    injections:   options.injections ?? [{ field: 'api_key', target: 'header', name: 'authorization', scheme: 'Bearer' }],
    responseType: options.responseType ?? (options.streaming ? 'stream' : 'json'),
  });
  const signal = init.signal ?? undefined;
  const busyRetry = new VaultBusyRetryPolicy();
  if (options.streaming) {
    return checked(await busyRetry.run(() => broker.executeStream(request, signal), signal));
  }

  const result = await busyRetry.run(() => broker.execute(request, signal), signal);
  const responseBody = options.responseType === 'base64' && typeof result.body === 'string'
    ? Buffer.from(result.body, 'base64')
    : result.body == null ? null : JSON.stringify(result.body);
  return checked(new Response(responseBody, {
    status:  result.status,
    headers: result.headers,
  }));
}
