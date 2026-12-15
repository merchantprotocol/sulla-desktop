// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';

import type {
  BrokerAgentIntegrationCredentialReadRequest,
  BrokerAgentIntegrationMetadataRequest,
  BrokerClaims,
  LocalVaultErrorResponse,
} from '../../../services/sulla-vault/src/contracts';
import { VaultBrokerError } from './VaultBrokerError';

/** Shared validation and error mapping for the container-backed broker client. */
export class LocalVaultBrokerClientSupport {
  static claimsFromContext(ctx: ToolExecutionContext): BrokerClaims {
    return {
      sub:                    ctx?.sub ?? '',
      agent_id:               ctx?.agent_id ?? '',
      pod_id:                 ctx?.pod_id ?? '',
      org_id:                 ctx.org_id,
      thread_id:              ctx.thread_id,
      job_id:                 ctx.job_id,
      workflow_execution_id: ctx.workflow_execution_id,
      credential_scope:       ctx.credential_scope,
    };
  }

  /** Agent metadata is restricted to website logins and the default Clerk account. */
  static agentMetadataRequest(
    ctx: ToolExecutionContext,
    integrationId: string,
    accountId?: string,
  ): { path: string; input: BrokerAgentIntegrationMetadataRequest } {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) ||
        (accountId !== undefined && (typeof accountId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)))) {
      throw new VaultBrokerError('invalid_operation', 'Agent metadata reference is invalid', 400);
    }
    const claims = LocalVaultBrokerClientSupport.claimsFromContext(ctx);
    // The graph fallback issues {}. Bind a missing integration while retaining
    // any account boundary. Leave item, repository and invalid scopes for Vault to refuse.
    const scope = claims.credential_scope;
    const unbound = scope === undefined ||
      (scope !== null && typeof scope === 'object' && !Array.isArray(scope) && scope.integration_id === undefined &&
        Object.keys(scope).every(key => key === 'account_id') &&
        (!Object.hasOwn(scope, 'account_id') || (typeof scope.account_id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(scope.account_id))));
    if (unbound &&
        (integrationId === 'website' || (integrationId === 'clerk' && accountId === 'default'))) {
      const boundAccountId = scope?.account_id ?? accountId;
      claims.credential_scope = {
        integration_id: integrationId,
        ...(boundAccountId !== undefined ? { account_id: boundAccountId } : {}),
      };
    }
    return {
      path:  `/v1/broker/integrations/${ encodeURIComponent(integrationId) }/agent-metadata`,
      input: { claims, ...(accountId ? { accountId } : {}) },
    };
  }

  /** Bind reads to one account while refusing to widen an existing item or repository scope. */
  static agentCredentialReadRequest(
    ctx: ToolExecutionContext,
    integrationId: string,
    accountId: string,
  ): { path: string; input: BrokerAgentIntegrationCredentialReadRequest } {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(integrationId) || !/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) {
      throw new VaultBrokerError('invalid_operation', 'Agent credential reference is invalid', 400);
    }
    const claims = LocalVaultBrokerClientSupport.claimsFromContext(ctx);
    const scope = claims.credential_scope as unknown;
    if (scope !== undefined) {
      if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
        throw new VaultBrokerError('policy_denied', 'Verified credential scope does not match this integration account', 403);
      }
      const existing = scope as Record<string, unknown>;
      if (Object.keys(existing).some(key => key !== 'integration_id' && key !== 'account_id') ||
          (existing.integration_id !== undefined && existing.integration_id !== integrationId) ||
          (existing.account_id !== undefined && existing.account_id !== accountId)) {
        throw new VaultBrokerError('policy_denied', 'Verified credential scope does not match this integration account', 403);
      }
    }
    claims.credential_scope = { integration_id: integrationId, account_id: accountId };
    return {
      path:  `/v1/broker/integrations/${ encodeURIComponent(integrationId) }/agent-credentials`,
      input: { claims, accountId },
    };
  }

  static assertEndpoint(endpoint: string): string {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || !['127.0.0.1', 'sulla_vault'].includes(url.hostname)) {
      throw new Error('Vault broker endpoint must use HTTPS at the configured Desktop or tools service address');
    }
    return url.toString().replace(/\/$/, '');
  }

  static async errorBody(response: Response): Promise<LocalVaultErrorResponse> {
    return response.json().catch(() => ({
      error: 'vault_unavailable', message: `Vault broker request failed (${ response.status })`,
    })) as Promise<LocalVaultErrorResponse>;
  }

  static brokerError(body: LocalVaultErrorResponse, status: number, retryAfter: string | null = null): VaultBrokerError {
    const reason = typeof body.reason === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(body.reason) ? body.reason : undefined;
    const seconds = retryAfter && /^\d{1,15}$/.test(retryAfter) ? Number(retryAfter) : undefined;
    const safeRetryAfter = seconds !== undefined && Number.isSafeInteger(seconds) && seconds > 0 ? String(seconds) : undefined;
    return new VaultBrokerError(body.error, body.message, status, reason, body.retryable === true, safeRetryAfter);
  }
}
