// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CLERK_ACCOUNT, CLERK_DEADLINE_MS, CLERK_OPERATION, clerkEndpoints, type ClerkEnvironment } from './ClerkEndpoints';
import { ClerkRawRequestEnvelope } from './ClerkRawRequestEnvelope';
import { ClerkError } from './ClerkError';
import { configuredVaultBrokerProvider, VaultBrokerError } from '../../../vault-broker';

import type { BrokerExecuteResponse, BrokerIntegrationMetadataResponse } from '../../../../../services/sulla-vault/src/contracts';
import type { LocalVaultBrokerClient } from '../../../vault-broker';
import type { ToolExecutionContext } from '../../tools/executionContext';

export { ClerkError };

const CLERK_BASE = 'https://api.clerk.com';
const PATH = /^(?:\/[A-Za-z0-9._~-]+)+$/;
const SAFE_PARAMETER = /^[A-Za-z0-9._~-]{1,250}$/;

export interface ClerkCaller {
  execution?:      ToolExecutionContext;
  deadlineAt?:     number;
  revalidate?:     () => Promise<ToolExecutionContext>;
  signal?:         AbortSignal;
}

interface ClerkClientPorts {
  broker:    Pick<LocalVaultBrokerClient, 'requestFor' | 'execute' | 'integrationMetadataForAgent'>;
  context:   (caller: ClerkCaller) => Promise<ToolExecutionContext>;
}

export interface ClerkSectionSettings {
  connected:       boolean;
  publishableKey?: string;
  instanceId?:     string;
  warning?:        string;
}

export type ClerkSettings = Record<ClerkEnvironment, ClerkSectionSettings>;

export function clerkSettings(data: BrokerIntegrationMetadataResponse): ClerkSettings {
  const account = data.accounts.find(account => account.accountId === CLERK_ACCOUNT);
  const section = (env: ClerkEnvironment): ClerkSectionSettings => {
    const props = account?.properties;
    const publishableKey = props?.[`${ env }_publishable_key`];
    const instanceId = props?.[`${ env }_instance_id`];
    return {
      connected: !!(account?.connected && instanceId && publishableKey),
      publishableKey,
      instanceId,
      warning:   props?.[`${ env }_warning`],
    };
  };
  return { staging: section('staging'), production: section('production') };
}

function object(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
}

function safeRetryAfter(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds > 0 ? String(seconds) : undefined;
}

function environmentOf(input: unknown): ClerkEnvironment {
  if (input === undefined || input === 'staging') return 'staging';
  if (input === 'production') return input;
  throw new ClerkError(400, 'Clerk environment must be staging or production.');
}

function canonicalUrl(pathInput: unknown, query: unknown): URL {
  if (typeof pathInput !== 'string' || pathInput.length > 8192 || pathInput.includes('#') || pathInput.includes('?')) {
    throw new ClerkError(400, 'Provide a relative Clerk Backend API path, for example /users.');
  }
  const path = pathInput;
  if (!PATH.test(path) || path.split('/').some(part => part === '.' || part === '..') ||
      /sk_(?:live|test)_/i.test(path)) throw new ClerkError(400, 'Invalid Clerk Backend API path.');
  const url = new URL(CLERK_BASE + (path.startsWith('/v1/') ? pathInput : `/v1${ pathInput }`));
  if (query !== undefined && !object(query)) throw new ClerkError(400, 'Clerk query must be a JSON object.');
  for (const [key, value] of Object.entries(object(query) ?? {})) {
    if (value === null || value === undefined) continue;
    url.searchParams.delete(key);
    for (const part of Array.isArray(value) ? value : [value]) {
      if (!['string', 'number', 'boolean'].includes(typeof part)) throw new ClerkError(400, 'Clerk query values must be strings, numbers, or booleans.');
      url.searchParams.append(key, String(part));
    }
  }
  return url;
}

function requestBody(input: unknown) {
  if (input === undefined) return undefined;
  if (!object(input)) throw new ClerkError(400, 'Clerk request body must be a JSON object.');
  return input;
}

function validateSpecialBody(path: string, input: unknown): Record<string, unknown> | undefined {
  const body = input === undefined ? undefined : object(input);
  if (input !== undefined && !body) throw new ClerkError(400, 'Clerk request body must be a JSON object.');
  if (/^\/v1\/sessions\/[^/]+\/revoke$/.test(path) && body) {
    if (Object.keys(body).some(key => key !== 'reset_client_trust') ||
        (Object.hasOwn(body, 'reset_client_trust') && typeof body.reset_client_trust !== 'boolean')) {
      throw new ClerkError(400, 'Session revocation only accepts reset_client_trust as a boolean option.');
    }
  }
  if (/^\/v1\/organizations\/[^/]+\/invitations\/[^/]+\/revoke$/.test(path) && body) {
    if (Object.keys(body).some(key => key !== 'requesting_user_id') ||
        (Object.hasOwn(body, 'requesting_user_id') &&
          (typeof body.requesting_user_id !== 'string' || !/^user_[A-Za-z0-9]{1,200}$/.test(body.requesting_user_id)))) {
      throw new ClerkError(400, 'Organization invitation revocation only accepts a valid requesting_user_id option.');
    }
  }
  return body;
}

function rejectsIgnoreExisting(path: string, body: Record<string, unknown> | undefined): boolean {
  return (path === '/v1/invitations' || /^\/v1\/organizations\/[^/]+\/invitations$/.test(path)) &&
    !!body && Object.keys(body).some(key => key.toLowerCase() === 'ignore_existing');
}

function responseError(status: number, body: unknown, retryAfter?: string, productionWrite = false): ClerkError {
  if (status === 404) return new ClerkError(status, 'Clerk could not find the requested resource.');
  if (status === 429) {
    const safe = safeRetryAfter(retryAfter);
    const seconds = safe ? Number(safe) : undefined;
    if (productionWrite) {
      return new ClerkError(429, 'Clerk rate-limited this request; check the target before retrying.', safe);
    }
    return new ClerkError(status, seconds ? `Clerk is rate limiting requests. Retry in ${ seconds } second${ seconds === 1 ? '' : 's' }.` : 'Clerk is rate limiting requests. Retry later.', safe);
  }
  if (status >= 500) {
    return new ClerkError(status, productionWrite
      ? 'Clerk write outcome is unknown; check the target before retrying.'
      : 'Clerk is temporarily unavailable. Check whether a write succeeded before retrying.');
  }
  if (status === 401 || status === 403) return new ClerkError(status, 'Clerk rejected the credential or denied this operation. Check the selected connection in Integrations.');
  const errors = object(body)?.errors;
  const codes = Array.isArray(errors) ? errors.map(error => object(error)?.code) : [];
  if (status === 409 || codes.some(code => typeof code === 'string' && /(?:already_exists|not_unique|duplicate|identifier_exists)/.test(code))) {
    return new ClerkError(status, 'A matching record already exists in Clerk.');
  }
  return new ClerkError(status, `Clerk rejected this request (HTTP ${ status }). Check the IDs and fields against the Clerk Backend API documentation.`);
}

export function clerkFailure(error: unknown): ClerkError {
  if (error instanceof ClerkError) return error;
  if (error instanceof VaultBrokerError) {
    if (error.status === 429) return new ClerkError(429, 'Clerk is rate limiting requests. Retry later.', safeRetryAfter(error.retryAfter));
    if (error.code === 'credential_field_missing') return new ClerkError(404, 'Clerk is not connected for this environment. Configure it in Integrations.');
    if (error.code === 'vault_locked') return new ClerkError(423, 'Unlock the Vault to use Clerk.');
    if (error.code === 'invalid_operation' && error.status === 400) return new ClerkError(400, error.message.replace(/sk_(?:live|test)_[A-Za-z0-9_-]+/g, '[REDACTED]'));
    if (error.code === 'invalid_operation' && error.status === 409) return new ClerkError(409, 'Clerk settings changed. Start a new request.');
    if (error.code === 'clerk_agent_not_allowed') return new ClerkError(403, error.message);
    if (error.code === 'clerk_write_outcome_unknown') return new ClerkError(502, error.message);
    if (error.code === 'policy_denied') return new ClerkError(403, 'Clerk authorization was denied, expired, or the connection changed. Nothing further was sent.');
    if (error.code === 'upstream_unavailable' || error.code === 'upstream_timeout') {
      return new ClerkError(502, 'Clerk did not return a response. Check whether a write succeeded before retrying.');
    }
  }
  return new ClerkError(503, 'The local Clerk connection is unavailable. Check Vault and try again.');
}

export class ClerkClient {
  constructor(private readonly ports: ClerkClientPorts) {}

  async config(caller: ClerkCaller, selected: unknown) {
    const environment = environmentOf(selected);
    // Bind this metadata load to the same trusted local principal as tool calls.
    const context = await this.ports.context(caller);
    const settings = clerkSettings(await this.ports.broker.integrationMetadataForAgent(context, 'clerk', CLERK_ACCOUNT, caller.signal));
    return { environment, ...settings[environment], environments: settings };
  }

  async named(name: string, input: Record<string, unknown>, caller: ClerkCaller): Promise<unknown> {
    if (name === 'get_config') return this.config(caller, input.environment);
    if (name === 'raw_request') {
      const result = await this.raw(input, caller);
      return result.body;
    }
    const endpoint = Object.hasOwn(clerkEndpoints, name) ? clerkEndpoints[name] : undefined;
    if (!endpoint) throw new ClerkError(404, 'Unknown Clerk tool.');
    const path = endpoint.path.replace(/\{([a-z_]+)\}/g, (_match, key: string) => {
      const value = input[key];
      if (typeof value !== 'string' || !SAFE_PARAMETER.test(value) || value === '.' || value === '..') {
        throw new ClerkError(400, `Provide a valid Clerk ${ key }.`);
      }
      return value;
    });
    const filters = object(input.filters);
    if (input.filters !== undefined && !filters) throw new ClerkError(400, 'Clerk filters must be a JSON object.');
    const query: Record<string, unknown> = { ...(endpoint.defaultStatus ? { status: endpoint.defaultStatus } : {}), ...filters };
    if (name === 'list_sessions' && !query.user_id && !query.client_id) throw new ClerkError(400, 'Specify filters.user_id or filters.client_id to list Clerk sessions.');
    let page: { limit: number; offset: number } | undefined;
    if (endpoint.paged) {
      const limit = input.limit === undefined ? 50 : input.limit;
      const offset = input.offset === undefined ? 0 : input.offset;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
          typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
        throw new ClerkError(400, 'Clerk pagination requires limit 1–500 and a non-negative integer offset.');
      }
      page = { limit, offset };
      Object.assign(query, page);
      if (['list_invitations', 'list_sessions'].includes(name)) query.paginated = true;
      if (name === 'list_users') {
        delete query.paginated;
        const cursor = input.starting_after ?? query.starting_after;
        if (cursor !== undefined && (typeof cursor !== 'string' || !/^user_[A-Za-z0-9]{1,200}$/.test(cursor) ||
          page.offset !== 0 || !this.cursorOrder(query.order_by))) {
          throw new ClerkError(400, 'Clerk user cursors require a valid starting_after user ID, offset 0, and order_by created_at.');
        }
        if (cursor !== undefined) query.starting_after = cursor;
      }
    }
    if (endpoint.body && !object(input.body)) throw new ClerkError(400, 'Provide a Clerk JSON body for this action.');
    const result = await this.raw({
      method:      endpoint.method,
      path,
      query,
      body:        endpoint.body || endpoint.optionalBody ? validateSpecialBody(path, input.body) : undefined,
      confirm:     input.confirm,
      environment: input.environment,
    }, caller);
    const body = result.body;
    if (!page) return body;
    const envelope = object(body);
    const items = Array.isArray(envelope?.data) ? envelope.data : Array.isArray(body) ? body : undefined;
    if (!items) throw new ClerkError(502, 'Clerk returned a list in an unsupported format.');
    const total = typeof envelope?.total_count === 'number' ? envelope.total_count : undefined;
    const next = page.offset + items.length;
    const hasNext = items.length > 0 && (total !== undefined ? next < total : items.length === page.limit);
    if (name === 'list_users') {
      const lastId = object(items.at(-1))?.id;
      const nextCursor = hasNext && page.offset === 0 && this.cursorOrder(query.order_by) && typeof lastId === 'string' ? lastId : null;
      return { items, total_count: total, next_offset: hasNext && !query.starting_after ? next : null, next_cursor: nextCursor };
    }
    return { items, total_count: total, next_offset: hasNext ? next : null };
  }

  private cursorOrder(order: unknown): boolean {
    return order === undefined || order === 'created_at' || order === '+created_at' || order === '-created_at';
  }

  async raw(input: Record<string, unknown>, caller: ClerkCaller): Promise<BrokerExecuteResponse> {
    const requestStartedAt = Date.now();
    const refusal = new ClerkRawRequestEnvelope().refusal(input, 'tool');
    if (refusal) throw new ClerkError(400, refusal);
    const environment = environmentOf(input.environment);
    if (input.accountId !== undefined && input.accountId !== CLERK_ACCOUNT) throw new ClerkError(404, 'Clerk uses the default account.');
    if (input.headers !== undefined && (!object(input.headers) || Object.keys(object(input.headers) ?? {}).length)) {
      throw new ClerkError(400, 'Clerk does not accept caller-supplied headers.');
    }
    const method = input.method === undefined ? 'GET' : typeof input.method === 'string' ? input.method.toUpperCase() : '';
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new ClerkError(400, 'Unsupported Clerk HTTP method.');
    const url = canonicalUrl(input.path, input.query);
    const body = validateSpecialBody(url.pathname, requestBody(input.body));
    if (method === 'POST' && ([...url.searchParams.keys()].some(key => key.toLowerCase() === 'ignore_existing') || rejectsIgnoreExisting(url.pathname, body))) {
      throw new ClerkError(400, 'Clerk invitation creation does not allow ignore_existing; duplicate invitations must be rejected.');
    }
    const context = await this.ports.context(caller);
    const deadlineAt = Math.min(caller.deadlineAt ?? requestStartedAt + CLERK_DEADLINE_MS, requestStartedAt + CLERK_DEADLINE_MS);
    if (deadlineAt <= Date.now()) throw new ClerkError(504, 'Clerk request deadline expired. Nothing further was sent.');
    const request = this.ports.broker.requestFor(context, {
      operation:    CLERK_OPERATION,
      ref:          { integrationId: 'clerk', accountId: CLERK_ACCOUNT },
      url:          url.toString(),
      method,
      body,
      injections:   [],
      responseType: 'json',
      clerk:        {
        environment,
        confirm: input.confirm === true,
        deadlineAt,
      },
    });
    if (Date.now() >= deadlineAt) throw new ClerkError(504, 'Clerk request deadline expired. Nothing further was sent.');
    if (caller.signal?.aborted) throw new ClerkError(400, 'Clerk request cancelled. Nothing was sent.');
    let response: BrokerExecuteResponse;
    try {
      response = await this.ports.broker.execute(request, caller.signal);
    } catch (error) {
      throw clerkFailure(error);
    }
    if (response.status < 200 || response.status >= 300) {
      throw responseError(
        response.status, response.body, response.headers['retry-after'], response.headers['x-sulla-clerk-production-write'] === 'true',
      );
    }
    return response;
  }

}

export function createDesktopClerkClient(): ClerkClient {
  const provider = configuredVaultBrokerProvider;
  return new ClerkClient({
    broker:    provider.requireConfiguredCredentialBroker(),
    context: async(caller) => {
      const scope = { integration_id: 'clerk', account_id: CLERK_ACCOUNT };
      let execution = caller.execution;
      if (caller.revalidate) {
        execution = await caller.revalidate();
      }
      if (!execution) throw new ClerkError(403, 'This Clerk call is missing a trusted agent context.');
      const existing = execution.credential_scope;
      if (!execution.sub || !execution.agent_id?.trim() || !execution.pod_id?.trim() ||
          (existing?.integration_id && existing.integration_id !== 'clerk') ||
          (existing?.account_id && existing.account_id !== CLERK_ACCOUNT) || existing?.item_id ||
          execution.exp <= Math.floor(Date.now() / 1_000)) {
        throw new ClerkError(403, 'This tool session is not authorized for Clerk.');
      }
      return { ...execution, credential_scope: scope };
    },
  });
}
