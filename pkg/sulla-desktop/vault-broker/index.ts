// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import { ProviderCallCorrelation } from './ProviderCallCorrelation';
import { BrokerStreamResponseHandler } from './BrokerStreamResponseHandler';
import { LocalVaultBrokerClientSupport } from './LocalVaultBrokerClientSupport';
import { VaultBrokerError } from './VaultBrokerError';
export { VaultBrokerError } from './VaultBrokerError';

import type {
  BrokerApprovalResponse,
  BrokerExecuteRequest,
  BrokerExecuteResponse,
  BrokerItemListResponse,
  BrokerIntegrationMetadataResponse,
  BrokerVaultItemWriteRequest,
  BrokerVaultItemUpdateRequest,
  BrokerVaultItemWriteResponse,
  BrokerIntegrationCredentialWriteRequest,
  BrokerWebsiteLoginFillAction,
  BrokerIntegrationAccountImportRequest,
  BrokerRelayCreateRequest,
  BrokerRelayCreateResponse,
  BrokerRelaySendRequest,
  SullaCloudSessionAdoptRequest,
  SullaCloudSessionResponse,
  SullaCloudDesktopRequest,
  AccountPasswordRewrapRequest,
  AccountPasswordRewrapResponse,
  VaultDeviceApprovalWrapRequest, VaultEnrollmentWrapRequest, VaultEnrollmentAdoptRequest,
  RecoveryKeyRotateResponse,
  LocalVaultErrorResponse,
} from '../../../services/sulla-vault/src/contracts';

export type {
  BrokerApprovalResponse,
  BrokerClaims,
  BrokerCredentialRef,
  BrokerExecuteRequest,
  BrokerExecuteResponse,
  BrokerItemListResponse,
  BrokerIntegrationMetadataResponse,
  BrokerVaultItemWriteRequest,
  BrokerVaultItemUpdateRequest,
  BrokerVaultItemWriteResponse,
  BrokerIntegrationCredentialWriteRequest,
  BrokerWebsiteLoginFillAction,
  BrokerInjection,
  BrokerRelayCreateRequest,
  BrokerRelayCreateResponse,
  BrokerRelaySendRequest,
  LocalVaultErrorResponse,
  SullaCloudSessionAdoptRequest,
  SullaCloudSessionResponse,
  SullaCloudDesktopRequest,
} from '../../../services/sulla-vault/src/contracts';
export type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
export {
  ProviderCliBridgeService,
  ProviderBridgeRevokedError,
  type ProviderCliAuthMode,
  type ProviderCliBridgeIdentity,
  type ProviderCliBridgeLease,
  type ProviderCliBridgeOptions,
  type ProviderCliIntegration,
  type ProviderCliName,
  type ProviderCliOpaqueConfig,
} from './providerCliBridge';

// Sulla Cloud relay events carry a <=1 MiB frame as an escaped JSON string.
const MAX_RELAY_EVENT_LINE_BYTES = 4 * 1024 * 1024;

export interface VaultRelayEvent {
  sequence: number;
  type:     string;
  payload:  unknown;
}

export interface VaultBrokerServiceIdentity {
  serviceId:    string;
  serviceToken: string;
}

export type VaultBrokerIdentityProvider = () => Promise<VaultBrokerServiceIdentity>;
export type VaultBrokerFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Desktop always uses its local container vault; hosted vault mode moved to merchantprotocol/sulla-server. */
export function usesContainerVaultAuthority(): boolean {
  return true;
}
export class VaultApprovalRequiredError extends VaultBrokerError {
  constructor(
    public readonly operationId: string,
    public readonly request: Readonly<BrokerExecuteRequest>,
    message = 'Vault approval is required for this operation',
    public readonly approvalContext?: LocalVaultErrorResponse['approvalContext'],
  ) {
    super('approval_required', message, 428);
    this.name = 'VaultApprovalRequiredError';
  }
}

export { configuredVaultBrokerProvider, VaultBrokerServiceProvider } from './VaultBrokerServiceProvider';
export type { VaultBrokerIdentityContextInput } from './VaultBrokerServiceProvider';

export class LocalVaultBrokerClient {
  private readonly endpoint: string;
  private readonly streamResponseHandler: BrokerStreamResponseHandler;

  constructor(
    endpoint: string,
    private readonly identity: VaultBrokerServiceIdentity | VaultBrokerIdentityProvider,
    private readonly transport: VaultBrokerFetch = (input, init) => fetch(input, init),
    private readonly streamTransport: VaultBrokerFetch = transport,
    private readonly invalidatePrincipal: () => void = () => {},
    private readonly desktopApprovalIdentity?: VaultBrokerIdentityProvider,
  ) {
    this.endpoint = LocalVaultBrokerClientSupport.assertEndpoint(endpoint);
    if (typeof identity !== 'function' && (!identity.serviceId || !identity.serviceToken)) {
      throw new Error('Vault broker service identity is not configured');
    }
    this.streamResponseHandler = new BrokerStreamResponseHandler(
      (request, signal, bridgeCallId, onRequestSent) => this.send('/v1/broker/execute-stream', request, signal, this.streamTransport, bridgeCallId, onRequestSent),
      (response, request) => this.throwResponse(response, request),
    );
  }

  requestFor(ctx: ToolExecutionContext, request: Omit<BrokerExecuteRequest, 'claims'>): BrokerExecuteRequest {
    try { return { ...request, claims: LocalVaultBrokerClientSupport.claimsFromContext(ctx) }; }
    catch (error) { this.observeError(error); throw error; }
  }

  async execute(request: BrokerExecuteRequest, signal?: AbortSignal): Promise<BrokerExecuteResponse> {
    const response = await this.send('/v1/broker/execute', request, signal);
    if (!response.ok) await this.throwResponse(response, request);
    return response.json() as Promise<BrokerExecuteResponse>;
  }

  async status(signal?: AbortSignal): Promise<{ state: string; unlocked: boolean; principalId?: string }> {
    // The service provider owns this shared status lookup's deadline. A canceled
    // lookup must not observe a late 401/423 and invalidate a newer cache entry.
    const response = await this.request('/v1/broker/status', 'GET', undefined, signal, this.transport, this.identity, {
      suppressAbortedObservations: true,
    });
    if (signal?.aborted) throw Object.assign(new Error('Vault status lookup was aborted'), { name: 'AbortError' });
    return response.json() as Promise<{ state: string; unlocked: boolean; principalId?: string }>;
  }

  async listItems(ctx: ToolExecutionContext, signal?: AbortSignal): Promise<BrokerItemListResponse> {
    const response = await this.request('/v1/broker/items', 'POST', { claims: LocalVaultBrokerClientSupport.claimsFromContext(ctx) }, signal);
    return response.json() as Promise<BrokerItemListResponse>;
  }

  async createItem(ctx: ToolExecutionContext, input: Omit<BrokerVaultItemWriteRequest, 'claims'>, signal?: AbortSignal): Promise<BrokerVaultItemWriteResponse> {
    const response = await this.request('/v1/broker/items/create', 'POST', { ...input, claims: LocalVaultBrokerClientSupport.claimsFromContext(ctx) }, signal);
    return response.json() as Promise<BrokerVaultItemWriteResponse>;
  }

  async updateItem(ctx: ToolExecutionContext, input: Omit<BrokerVaultItemUpdateRequest, 'claims'>, signal?: AbortSignal): Promise<BrokerVaultItemWriteResponse> {
    const response = await this.request(`/v1/broker/items/${ encodeURIComponent(input.itemId) }`, 'PATCH', { ...input, claims: LocalVaultBrokerClientSupport.claimsFromContext(ctx) }, signal);
    return response.json() as Promise<BrokerVaultItemWriteResponse>;
  }

  async setIntegrationCredential(ctx: ToolExecutionContext, input: Omit<BrokerIntegrationCredentialWriteRequest, 'claims' | 'integrationId'> & { integrationId: string }, signal?: AbortSignal): Promise<BrokerVaultItemWriteResponse> {
    const response = await this.request(`/v1/broker/integrations/${ encodeURIComponent(input.integrationId) }/credential`, 'PUT', { ...input, claims: LocalVaultBrokerClientSupport.claimsFromContext(ctx) }, signal);
    return response.json() as Promise<BrokerVaultItemWriteResponse>;
  }

  /** Fetches a renderer-encrypted website login action; credential plaintext never enters this client. */
  async prepareWebsiteLoginFill(
    accountId: string,
    publicKey: unknown,
    tabOrigin: string,
    displayNameCandidate?: string,
    signal?: AbortSignal,
  ): Promise<BrokerWebsiteLoginFillAction> {
    if (!this.desktopApprovalIdentity) {
      throw new VaultBrokerError('vault_unavailable', 'Desktop website-login fill identity is not configured', 503);
    }
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(accountId) ||
        !publicKey || typeof publicKey !== 'object' || Array.isArray(publicKey) ||
        typeof tabOrigin !== 'string' || !tabOrigin.trim() ||
        (displayNameCandidate !== undefined && typeof displayNameCandidate !== 'string')) {
      throw new VaultBrokerError('invalid_operation', 'Website login fill request is invalid', 400);
    }
    const response = await this.request('/v1/broker/website-login/fill-action', 'POST', {
      accountId,
      publicKey,
      tabOrigin,
      displayNameCandidate,
    }, signal, this.transport, this.desktopApprovalIdentity);
    return response.json() as Promise<BrokerWebsiteLoginFillAction>;
  }

  async integrationMetadata(
    integrationId: string,
    accountId?: string,
    signal?: AbortSignal,
  ): Promise<BrokerIntegrationMetadataResponse> {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) ||
        (accountId !== undefined && !/^[A-Za-z0-9._-]{1,128}$/.test(accountId))) {
      throw new VaultBrokerError('invalid_operation', 'Integration metadata reference is invalid', 400);
    }
    const url = new URL(`${ this.endpoint }/v1/broker/integrations/${ encodeURIComponent(integrationId) }/metadata`);
    if (accountId) url.searchParams.set('accountId', accountId);
    const response = await this.request(`${ url.pathname }${ url.search }`, 'GET', undefined, signal);
    return response.json() as Promise<BrokerIntegrationMetadataResponse>;
  }

  /** Clerk-only, allowlist-guarded metadata read for a verified agent caller. */
  async integrationMetadataForAgent(ctx: ToolExecutionContext, integrationId: string, accountId: string, signal?: AbortSignal) {
    const { path, input } = LocalVaultBrokerClientSupport.agentMetadataRequest(ctx, integrationId, accountId);
    return (await this.request(path, 'POST', input, signal)).json() as Promise<BrokerIntegrationMetadataResponse>;
  }

  async setActiveIntegrationAccount(
    integrationId: string,
    accountId: string,
    signal?: AbortSignal,
  ): Promise<BrokerIntegrationMetadataResponse> {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) {
      throw new VaultBrokerError('invalid_operation', 'Integration account reference is invalid', 400);
    }
    const response = await this.request(`/v1/broker/integrations/${ encodeURIComponent(integrationId) }/active-account`, 'PUT', { accountId }, signal);
    return response.json() as Promise<BrokerIntegrationMetadataResponse>;
  }

  async executeStream(request: BrokerExecuteRequest, signal?: AbortSignal): Promise<Response> {
    return this.streamResponseHandler.execute(request, signal);
  }

  /** Provider bridge calls only: propagate its locally minted id through a dedicated header. */
  async executeProviderStream(
    request: BrokerExecuteRequest, signal: AbortSignal | undefined, callId: string,
    onRequestSent?: () => void,
  ): Promise<Response> {
    ProviderCallCorrelation.assertValid(callId);
    return this.streamResponseHandler.execute(request, signal, callId, onRequestSent);
  }

  async createRelay(
    ctx: ToolExecutionContext,
    operation: BrokerRelayCreateRequest['operation'],
    ref: BrokerRelayCreateRequest['ref'],
    signal?: AbortSignal,
    approvalId?: string,
    params?: BrokerRelayCreateRequest['params'],
  ): Promise<BrokerRelayCreateResponse> {
    const request: BrokerRelayCreateRequest = { claims: LocalVaultBrokerClientSupport.claimsFromContext(ctx), operation, ref };
    if (approvalId) (request as BrokerRelayCreateRequest & { approvalId?: string }).approvalId = approvalId;
    if (params) request.params = params;
    const response = await this.request('/v1/broker/relay/session', 'POST', request, signal);
    return response.json() as Promise<BrokerRelayCreateResponse>;
  }

  async relayEvents(relayId: string, signal?: AbortSignal): Promise<Response> {
    return this.request(`/v1/broker/relay/${ encodeURIComponent(relayId) }/events`, 'GET', undefined, signal, this.streamTransport);
  }

  async * relayEventStream(relayId: string, signal?: AbortSignal): AsyncIterable<VaultRelayEvent> {
    const response = await this.relayEvents(relayId, signal);
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('application/x-ndjson')) {
      await response.body?.cancel();
      throw new VaultBrokerError('invalid_response', 'Vault relay returned an invalid content type', 502);
    }
    if (!response.body) throw new VaultBrokerError('vault_unavailable', 'Vault relay returned no event stream', 502);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    try {
      while (!signal?.aborted) {
        const { done, value } = await reader.read();
        pending += decoder.decode(value, { stream: !done });
        if (Buffer.byteLength(pending) > MAX_RELAY_EVENT_LINE_BYTES && !pending.includes('\n')) {
          throw new VaultBrokerError('response_too_large', 'Vault relay event exceeds the client bound', 502);
        }
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          if (Buffer.byteLength(line) > MAX_RELAY_EVENT_LINE_BYTES) {
            throw new VaultBrokerError('response_too_large', 'Vault relay event exceeds the client bound', 502);
          }
          const event = JSON.parse(line) as Partial<VaultRelayEvent>;
          if (!Number.isSafeInteger(event.sequence) || typeof event.type !== 'string') {
            throw new VaultBrokerError('invalid_response', 'Vault relay returned an invalid event', 502);
          }
          yield event as VaultRelayEvent;
        }
        if (done) break;
      }
      if (pending.trim()) throw new VaultBrokerError('invalid_response', 'Vault relay ended with a partial event', 502);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  async relaySend(relayId: string, payload: BrokerRelaySendRequest, signal?: AbortSignal): Promise<void> {
    const response = await this.request(`/v1/broker/relay/${ encodeURIComponent(relayId) }/send`, 'POST', payload, signal);
    await response.body?.cancel();
  }

  async closeRelay(relayId: string, signal?: AbortSignal): Promise<void> {
    const response = await this.request(`/v1/broker/relay/${ encodeURIComponent(relayId) }`, 'DELETE', undefined, signal);
    await response.body?.cancel();
  }

  protected async request(
    path: string,
    method: string,
    body?: unknown,
    signal?: AbortSignal,
    transport = this.transport,
    identityProvider: VaultBrokerServiceIdentity | VaultBrokerIdentityProvider = this.identity,
    options: { suppressAbortedObservations?: boolean } = {},
  ): Promise<Response> {
    const shouldObserve = () => !options.suppressAbortedObservations || !signal?.aborted;
    try {
      const headers = await this.serviceHeaders(body !== undefined, identityProvider);
      // Identity resolution is asynchronous; do not dispatch a lookup that
      // expired while its OS-protected transport identity was being loaded.
      if (options.suppressAbortedObservations && signal?.aborted) {
        throw Object.assign(new Error('Vault status lookup was aborted'), { name: 'AbortError' });
      }
      const response = await transport(`${ this.endpoint }${ path }`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      });
      if (shouldObserve()) this.observeResponse(response);
      if (!response.ok) await this.throwRelayResponse(response, shouldObserve);
      return response;
    } catch (error) {
      if (shouldObserve()) this.observeError(error);
      throw error;
    }
  }

  private async send(
    path: string, request: BrokerExecuteRequest, signal?: AbortSignal,
    transport = this.transport, bridgeCallId?: string, onRequestSent?: () => void,
  ): Promise<Response> {
    if (!request.claims?.sub || !request.claims.agent_id || !request.claims.pod_id) {
      const error = new VaultBrokerError('invalid_caller_identity', 'Vault broker request has incomplete caller claims', 401);
      this.observeError(error);
      throw error;
    }
    try {
      const headers = ProviderCallCorrelation.headersWithBridgeCallId(await this.serviceHeaders(true), bridgeCallId);
      onRequestSent?.();
      const response = await transport(`${ this.endpoint }${ path }`, {
        method:  'POST',
        headers,
        body:    JSON.stringify(request),
        signal,
      });
      this.observeResponse(response);
      return response;
    } catch (error) {
      this.observeError(error);
      throw error;
    }
  }

  private observeResponse(response: Response): void {
    if (response.status === 401 || response.status === 423) this.invalidatePrincipal();
  }

  private observeError(error: unknown): void {
    if (error instanceof VaultBrokerError && ['vault_locked', 'invalid_caller_identity'].includes(error.code)) {
      this.invalidatePrincipal();
    }
  }

  private async serviceHeaders(
    json: boolean,
    identityProvider: VaultBrokerServiceIdentity | VaultBrokerIdentityProvider = this.identity,
  ): Promise<Record<string, string>> {
    const identity = typeof identityProvider === 'function' ? await identityProvider() : identityProvider;
    if (!identity.serviceId || !identity.serviceToken) {
      throw new VaultBrokerError('vault_unavailable', 'Vault broker service identity is not configured', 503);
    }
    return {
      authorization:        `Bearer ${ identity.serviceToken }`,
      'x-sulla-service-id': identity.serviceId,
      ...(json ? { 'content-type': 'application/json' } : {}),
    };
  }

  private async throwRelayResponse(response: Response, shouldObserve: () => boolean = () => true): Promise<never> {
    const error = LocalVaultBrokerClientSupport.brokerError(await LocalVaultBrokerClientSupport.errorBody(response), response.status);
    if (shouldObserve()) this.observeError(error);
    throw error;
  }

  private async throwResponse(response: Response, request: BrokerExecuteRequest): Promise<never> {
    const body = await LocalVaultBrokerClientSupport.errorBody(response);
    if (response.status === 428 && body.error === 'approval_required' && body.operationId) {
      throw new VaultApprovalRequiredError(body.operationId, Object.freeze(structuredClone(request)), body.message, body.approvalContext);
    }
    const error = LocalVaultBrokerClientSupport.brokerError(body, response.status, response.headers.get('retry-after'));
    this.observeError(error);
    throw error;
  }
}

export { LocalVaultApprovalClient } from './LocalVaultApprovalClient';
import { LocalVaultApprovalClient } from './LocalVaultApprovalClient';
