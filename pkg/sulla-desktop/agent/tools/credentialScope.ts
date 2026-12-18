// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { configuredVaultBrokerProvider } from '../../vault-broker';
import { getIntegrationService } from '../services/IntegrationService';

import type { ToolExecutionContext } from './executionContext';

/** Narrow verified caller authority to a trusted runtime-selected credential. */
export async function scopeToolExecutionContext(
  ctx: ToolExecutionContext,
  integrationId: string,
  repository?: string,
  options?: { strict?: boolean },
): Promise<ToolExecutionContext> {
  const accountId = options?.strict
    ? await getIntegrationService().getActiveAccountId(integrationId, { strict: true })
    : await getIntegrationService().getActiveAccountId(integrationId);
  const existing = ctx.credential_scope;
  if (existing && (
    existing.integration_id !== integrationId ||
    existing.account_id !== accountId ||
    (existing.repository !== undefined && repository !== undefined && existing.repository !== repository)
  )) {
    throw new Error('Verified credential scope does not match the selected tool target');
  }
  const resolvedRepository = repository ?? existing?.repository;
  return {
    ...ctx,
    credential_scope: {
      integration_id: integrationId,
      account_id:     accountId,
      ...(resolvedRepository ? { repository: resolvedRepository } : {}),
    },
  };
}

/** Narrow verified caller authority to an explicitly chosen integration account. */
export async function scopeToolExecutionContextToAccount(
  ctx: ToolExecutionContext,
  integrationId: string,
  accountId: string,
): Promise<ToolExecutionContext> {
  const accounts = await getIntegrationService().getAccounts(integrationId);
  const match = accounts.find(candidate => candidate.account_id === accountId);
  if (!match || match.credentialRequired === false) {
    throw new Error(`Unknown ${ integrationId } account: ${ accountId }`);
  }
  const existing = ctx.credential_scope;
  if (existing && (existing.integration_id !== integrationId || existing.account_id !== accountId)) {
    throw new Error('Verified credential scope does not match the selected tool target');
  }
  return {
    ...ctx,
    credential_scope: {
      integration_id: integrationId,
      account_id:     accountId,
    },
  };
}

export function githubRepositoryFromArgs(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const values = args as Record<string, unknown>;
  const explicit = typeof values.repository === 'string' ? values.repository.trim().replace(/^\/+|\/+$/g, '') : '';
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(explicit)) return explicit;
  const owner = typeof values.owner === 'string' ? values.owner.trim() : '';
  const repo = typeof values.repo === 'string' ? values.repo.trim() : '';
  return owner && repo ? `${ owner }/${ repo }` : undefined;
}

/** Resolve only from broker-authorized metadata before minting item authority. */
export async function scopeItemExecutionContext(ctx: ToolExecutionContext, item: string): Promise<ToolExecutionContext> {
  const { items } = await configuredVaultBrokerProvider.requireConfiguredCredentialBroker().listItems(ctx);
  const matches = items.filter(candidate => candidate.id === item || candidate.name === item);
  if (matches.length !== 1) throw new Error(matches.length ? 'Vault item name is ambiguous; use its id' :
    'Vault item is not opened to this agent, has expired, or has no usage rules set');
  if (ctx.credential_scope && ctx.credential_scope.item_id !== matches[0].id) {
    throw new Error('Verified credential scope does not match the selected vault item');
  }
  return { ...ctx, credential_scope: { item_id: matches[0].id } };
}
