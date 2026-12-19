// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';

import type {
  BrokerAgentIntegrationMetadataRequest,
  BrokerAgentIntegrationPresenceRequest,
  BrokerClaims,
  LocalVaultErrorResponse,
} from '../../../services/sulla-vault/src/contracts';
import { VaultBrokerError } from './VaultBrokerError';

/** Shared validation and error mapping for the container-backed broker client. */
export class LocalVaultBrokerClientSupport {
  private static readonly IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
  private static readonly BROKER_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/;
  private static readonly CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
  private static readonly DOUBLE_ENCODED_PERCENT_PATTERN = /%25/i;
  static claimsFromContext(ctx: ToolExecutionContext): BrokerClaims {
    const onServer = ctx?.on_server === true || (typeof ctx?.iss === 'string' && ctx.iss.trim().length > 0 && ctx.iss !== 'sulla-desktop');
    return {
      sub:                    ctx?.sub ?? '',
      agent_id:               ctx?.agent_id ?? '',
      pod_id:                 ctx?.pod_id ?? '',
      org_id:                 ctx.org_id,
      thread_id:              ctx.thread_id,
      job_id:                 ctx.job_id,
      workflow_execution_id: ctx.workflow_execution_id,
      ...(onServer ? { on_server: true } : {}),
      credential_scope:       ctx.credential_scope,
    };
  }

  /** Agent metadata is restricted to website logins, Twilio accounts, and the default Clerk account. */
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
        (integrationId === 'website' || integrationId === 'twilio' || (integrationId === 'clerk' && accountId === 'default'))) {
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

  /**
   * Bind only a verified runtime identity to one exact account for dynamic presence reads.
   * Preserves `on_server`, refuses to widen any pre-existing `credential_scope`, and canonicalizes
   * `integrationId` once so client-side binding matches Vault's strict scope check.
   */
  static agentIntegrationPresenceRequest(
    ctx: ToolExecutionContext,
    integrationId: string,
    accountId: string,
    excludedPropertyNames: readonly string[] = [],
  ): { path: string; input: BrokerAgentIntegrationPresenceRequest } {
    const canonicalIntegrationId = LocalVaultBrokerClientSupport.canonicalizeIntegrationId(integrationId);
    if (typeof accountId !== 'string' ||
        LocalVaultBrokerClientSupport.CONTROL_CHAR_PATTERN.test(accountId) ||
        accountId.includes('/') || accountId.includes('\\') ||
        !LocalVaultBrokerClientSupport.IDENTIFIER_PATTERN.test(accountId) ||
        accountId === '.' || accountId === '..' ||
        !ctx || typeof ctx.agent_id !== 'string' ||
        !LocalVaultBrokerClientSupport.BROKER_IDENTIFIER_PATTERN.test(ctx.agent_id) ||
        !Array.isArray(excludedPropertyNames) || excludedPropertyNames.length > 512 ||
        excludedPropertyNames.some(name => typeof name !== 'string' || !LocalVaultBrokerClientSupport.IDENTIFIER_PATTERN.test(name))) {
      throw new VaultBrokerError('invalid_operation', 'Agent integration presence reference is invalid', 400);
    }
    const claims = LocalVaultBrokerClientSupport.claimsFromContext(ctx);
    const rawScope = claims.credential_scope as unknown;
    if (rawScope !== undefined) {
      if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope)) {
        throw new VaultBrokerError('policy_denied', 'Verified integration scope is invalid', 403);
      }
      const scope = rawScope as Record<string, unknown>;
      if (Object.keys(scope).some(key => key !== 'integration_id' && key !== 'account_id') ||
          (scope.integration_id !== undefined && scope.integration_id !== canonicalIntegrationId) ||
          (scope.account_id !== undefined && scope.account_id !== accountId)) {
        throw new VaultBrokerError('policy_denied', 'Verified integration scope does not match this presence read', 403);
      }
    }
    claims.credential_scope = { integration_id: canonicalIntegrationId, account_id: accountId };
    return {
      path:  `/v1/broker/integrations/${ encodeURIComponent(canonicalIntegrationId) }/presence`,
      input: { claims, accountId, excludedPropertyNames: [...excludedPropertyNames] },
    };
  }

  private static canonicalizeIntegrationId(raw: unknown): string {
    if (typeof raw !== 'string' || raw.length === 0 ||
        LocalVaultBrokerClientSupport.CONTROL_CHAR_PATTERN.test(raw) ||
        raw.includes('/') || raw.includes('\\') ||
        LocalVaultBrokerClientSupport.DOUBLE_ENCODED_PERCENT_PATTERN.test(raw)) {
      throw new VaultBrokerError('invalid_operation', 'Agent integration presence reference is invalid', 400);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      throw new VaultBrokerError('invalid_operation', 'Agent integration presence reference is invalid', 400);
    }
    if (LocalVaultBrokerClientSupport.CONTROL_CHAR_PATTERN.test(decoded) ||
        decoded.includes('/') || decoded.includes('\\') || decoded.includes('%')) {
      throw new VaultBrokerError('invalid_operation', 'Agent integration presence reference is invalid', 400);
    }
    const canonical = decoded.trim().toLowerCase();
    if (!LocalVaultBrokerClientSupport.IDENTIFIER_PATTERN.test(canonical) || canonical === '.' || canonical === '..') {
      throw new VaultBrokerError('invalid_operation', 'Agent integration presence reference is invalid', 400);
    }
    return canonical;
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
