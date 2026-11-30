// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LocalVaultError } from './LocalVaultError.js';
import type {
  ProviderCliAuthMode, ProviderCliIntegration, ProviderCliLeaseBinding, ProviderCliLeaseInput,
  ProviderCliLeaseRecord, ProviderCliOperation, ProviderCliProvider, ProviderCliWorkloadAssertionClaims,
} from './ProviderCliCapabilityService.js';

/** Parses the signed workload grant and enforces provider-lane/request-binding invariants. */
export class ProviderCliLeasePolicy {
  parseInput(value: unknown): ProviderCliLeaseInput {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw this.invalidRequest();
    const body = value as Record<string, unknown>;
    const agentId = this.requiredIdentifier(body.agentId, /^[A-Za-z0-9._-]{1,128}$/);
    const jobId = this.requiredIdentifier(body.jobId, /^[A-Za-z0-9._:-]{1,256}$/);
    const containerId = this.requiredIdentifier(body.containerId, /^[A-Za-z0-9._:-]{1,256}$/);
    const integrationId = body.integrationId;
    const accountId = this.requiredIdentifier(body.accountId, /^[A-Za-z0-9._-]{1,128}$/);
    const provider = body.provider;
    const authMode = body.authMode;
    if (!['anthropic', 'openai'].includes(String(provider)) ||
      !['anthropic', 'claude-code', 'openai', 'codex'].includes(String(integrationId)) ||
      !['api_key', 'chatgpt_oauth'].includes(String(authMode))) throw this.invalidRequest();

    const typedProvider = provider as ProviderCliProvider;
    const typedIntegration = integrationId as ProviderCliIntegration;
    const typedAuthMode = authMode as ProviderCliAuthMode;
    if (!this.validLane(typedProvider, typedIntegration, typedAuthMode)) throw this.denied();

    const allowedOperations = this.allowedOperations(typedProvider, typedIntegration);
    if (!Array.isArray(body.operations) || body.operations.length === 0 || body.operations.length > allowedOperations.length ||
      body.operations.some(operation => typeof operation !== 'string' || !allowedOperations.includes(operation as ProviderCliOperation)) ||
      new Set(body.operations).size !== body.operations.length) throw this.denied();

    return {
      agentId, jobId, containerId,
      provider: typedProvider,
      integrationId: typedIntegration,
      accountId,
      authMode: typedAuthMode,
      operations: [...body.operations] as ProviderCliOperation[],
    };
  }

  parseWorkload(context: ProviderCliWorkloadAssertionClaims): ProviderCliWorkloadAssertionClaims {
    const input = this.parseInput(context);
    const subjectId = context.subjectId === undefined
      ? undefined : this.requiredIdentifier(context.subjectId, /^[A-Za-z0-9._-]{1,128}$/);
    if ((subjectId === undefined) !== (context.generation === undefined) ||
      (context.generation !== undefined && (!Number.isSafeInteger(context.generation) || context.generation < 0))) throw this.denied();
    return { ...input, ...(subjectId !== undefined ? { subjectId, generation: context.generation } : {}) };
  }

  assertInputMatches(left: ProviderCliLeaseInput, right: ProviderCliLeaseInput): void {
    if (left.agentId !== right.agentId || left.jobId !== right.jobId || left.containerId !== right.containerId ||
      left.provider !== right.provider || left.integrationId !== right.integrationId || left.accountId !== right.accountId ||
      left.authMode !== right.authMode || left.operations.length !== right.operations.length ||
      left.operations.some((operation, index) => operation !== right.operations[index])) throw this.denied();
  }

  bindingForWorkload(leaseId: string, workload: ProviderCliWorkloadAssertionClaims): ProviderCliLeaseBinding {
    if (workload.subjectId === undefined || workload.generation === undefined) throw this.denied();
    return {
      leaseId,
      subjectId: workload.subjectId,
      generation: workload.generation,
      agentId: workload.agentId,
      jobId: workload.jobId,
      containerId: workload.containerId,
      provider: workload.provider,
      integrationId: workload.integrationId,
      accountId: workload.accountId,
      authMode: workload.authMode,
    };
  }

  bindingForRecord(record: ProviderCliLeaseRecord): ProviderCliLeaseBinding {
    return {
      leaseId: record.leaseId,
      subjectId: record.subjectId,
      generation: record.generation,
      agentId: record.agentId,
      jobId: record.jobId,
      containerId: record.containerId,
      provider: record.provider,
      integrationId: record.integrationId,
      accountId: record.accountId,
      authMode: record.authMode,
    };
  }

  validLane(provider: ProviderCliProvider, integrationId: ProviderCliIntegration, authMode: ProviderCliAuthMode): boolean {
    return provider === 'anthropic'
      ? (integrationId === 'anthropic' || integrationId === 'claude-code') && authMode === 'api_key'
      : integrationId === 'openai' && authMode === 'api_key' || integrationId === 'codex' && authMode === 'chatgpt_oauth';
  }

  allowedOperations(provider: ProviderCliProvider, integrationId: ProviderCliIntegration): ProviderCliOperation[] {
    if (provider === 'anthropic') return ['anthropic.messages'];
    return integrationId === 'codex' ? ['openai.responses'] : ['openai.responses', 'openai.chat_completions'];
  }

  private requiredIdentifier(value: unknown, pattern: RegExp): string {
    if (typeof value !== 'string' || !pattern.test(value)) throw this.invalidRequest();
    return value;
  }

  private invalidRequest(): LocalVaultError {
    return new LocalVaultError('invalid_request', 400, 'Provider CLI lease request is invalid');
  }

  private denied(): LocalVaultError {
    return new LocalVaultError('provider_cli_lease_denied', 403, 'Provider CLI capability is not authorized');
  }
}
