// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentWaitRequest } from './AgentWaitRequest';
import { ProviderQuotaGateHolder } from '../languagemodels/quota/ProviderQuotaGateHolder';
import { QuotaGateKey } from '../languagemodels/quota/QuotaGateKey';
import { QuotaReasonFormatter } from '../languagemodels/quota/QuotaReasonFormatter';

import type { ProviderQuotaGate } from '../languagemodels/quota/ProviderQuotaGate';
import type { QuotaGateDecision } from '../languagemodels/quota/QuotaGateTypes';

export interface QuotaWaitContext {
  providerId: string;
  accountKey?: string;
  accountRef?: string;
  decision: Extract<QuotaGateDecision, { blocked: true }>;
  statusText: string;
}

interface AgentModelMetadata {
  provider?: string;
  model?: string;
  workerModelRoute?: { selected?: number; candidates?: Array<{ provider?: string }>; connections?: Record<string, string> };
  modelOverride?: { provider?: string; connections?: Record<string, string> };
  agent?: { provider?: string; model?: string; status?: string; blocker_reason?: string };
  quotaWait?: { providerId?: string; accountRef?: string; untilMs?: number; reason?: string };
}

/** Shared model-route, wait-state and durable-wait policy for quota parking. */
export class QuotaWaitParkingPolicy {
  static readonly MIN_WAIT_SECONDS = 60;
  static readonly MAX_WAIT_SECONDS = 7 * 24 * 60 * 60;
  private readonly keys = new QuotaGateKey();
  private readonly formatter = new QuotaReasonFormatter();

  constructor(
    private readonly gate: ProviderQuotaGate = ProviderQuotaGateHolder.shared(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Resolves known subscription identity, then checks the shared provider/account gate. */
  async check(state: { metadata?: Record<string, unknown> }, error?: unknown): Promise<QuotaWaitContext | undefined> {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    const refusal = error && typeof error === 'object' ? error as { name?: unknown; providerId?: unknown; accountKey?: unknown } : undefined;
    const isGateRefusal = refusal?.name === 'ProviderQuotaWaitActive';
    const providerId = isGateRefusal && typeof refusal?.providerId === 'string' ? refusal.providerId : this.providerFor(meta);
    if (!providerId) return undefined;
    const accountKey = (isGateRefusal && typeof refusal?.accountKey === 'string' ? refusal.accountKey : undefined)
      ?? this.accountKeyFor(meta, providerId) ?? await this.resolveActiveAccount(providerId);
    return this.applyDecision(state, providerId, accountKey, this.gate.check(providerId, accountKey));
  }

  /** Fast metadata-only check for synchronous background writers. */
  checkKnownRoute(state: { metadata?: Record<string, unknown> }): QuotaWaitContext | undefined {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    const providerId = this.providerFor(meta);
    if (!providerId) return undefined;
    const accountKey = this.accountKeyFor(meta, providerId);
    return this.applyDecision(state, providerId, accountKey, this.gate.check(providerId, accountKey));
  }

  clearState(state: { metadata?: Record<string, unknown> }): void {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    if (!meta.quotaWait) return;
    delete meta.quotaWait;
    if (meta.agent?.status === 'blocked') {
      meta.agent.status = 'in_progress';
      delete meta.agent.blocker_reason;
    }
  }

  /** Resolves the currently authenticated account for a human quota action. */
  async resolveAccountKey(providerId: string): Promise<string | undefined> {
    return this.resolveActiveAccount(providerId);
  }

  statusText(context: QuotaWaitContext, stillWaiting = false): string {
    return stillWaiting
      ? `Still ${context.decision.reason}. Your input is queued; no model run was started.`
      : context.statusText;
  }

  waitReason(context: QuotaWaitContext): string {
    const account = context.accountRef ?? 'provider';
    return `${context.statusText} [quota-wait provider=${context.providerId.toLowerCase()} account=${account}]`;
  }

  waitRequest(context: QuotaWaitContext): AgentWaitRequest {
    const seconds = Math.max(QuotaWaitParkingPolicy.MIN_WAIT_SECONDS,
      Math.min(QuotaWaitParkingPolicy.MAX_WAIT_SECONDS, Math.ceil((context.decision.untilMs - this.now()) / 1000)));
    return AgentWaitRequest.create(seconds, this.waitReason(context), new Date(this.now()));
  }

  static waitIdentity(reason: unknown): { providerId: string; accountRef?: string } | undefined {
    const match = typeof reason === 'string'
      ? reason.match(/\[quota-wait provider=([^\s\]]+) account=([^\]]+)\]/i)
      : undefined;
    if (!match) return undefined;
    return { providerId: decodeURIComponent(match[1]).toLowerCase(), ...(match[2] !== 'provider' ? { accountRef: match[2] } : {}) };
  }

  private applyDecision(
    state: { metadata?: Record<string, unknown> },
    providerId: string,
    accountKey: string | undefined,
    decision: QuotaGateDecision,
  ): QuotaWaitContext | undefined {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    if (!decision.blocked) {
      this.clearState(state);
      return undefined;
    }
    const normalizedProvider = decision.providerId || providerId;
    const accountRef = this.keys.accountRef(accountKey);
    const provider = this.formatter.providerLabel(normalizedProvider);
    const reset = this.formatter.localTime(decision.untilMs);
    const statusText = decision.kind === 'rate_limit'
      ? `Waiting for ${provider} rate limit to clear at ${reset}`
      : `Waiting for ${provider} quota reset at ${reset}`;
    meta.quotaWait = {
      providerId: normalizedProvider,
      ...(accountRef ? { accountRef } : {}),
      untilMs: decision.untilMs,
      reason: decision.reason,
    };
    meta.agent = {
      ...(meta.agent ?? {}),
      status: 'blocked',
      blocker_reason: statusText,
    };
    return { providerId: normalizedProvider, ...(accountKey ? { accountKey } : {}), ...(accountRef ? { accountRef } : {}), decision, statusText };
  }

  private providerFor(meta: AgentModelMetadata): string {
    const override = String(meta.modelOverride?.provider ?? '').trim();
    if (override) return override;
    const route = meta.workerModelRoute;
    const selected = route?.candidates?.[Number.isInteger(route.selected) ? route.selected! : 0]?.provider;
    return String(selected || meta.agent?.provider || meta.provider || '').trim();
  }

  private accountKeyFor(meta: AgentModelMetadata, providerId: string): string | undefined {
    const key = meta.modelOverride?.connections?.[providerId] || meta.workerModelRoute?.connections?.[providerId];
    return typeof key === 'string' && key.trim() ? key.trim() : undefined;
  }

  private async resolveActiveAccount(providerId: string): Promise<string | undefined> {
    try {
      if (providerId === 'codex') {
        const { getIntegrationService } = await import('./IntegrationService');
        return await getIntegrationService().getActiveAccountId('codex', { strict: true });
      }
      if (providerId === 'claude-code') {
        const { claudeCredentialResolver } = await import('../languagemodels/credentials/ClaudeCredentialResolver');
        const credential = await claudeCredentialResolver.resolve({ strictMetadata: true });
        return credential.kind === 'oauth-capability' ? credential.accountId || undefined : undefined;
      }
    } catch { /* An unavailable account authority must not turn into a guessed identity. */ }
    return undefined;
  }
}
