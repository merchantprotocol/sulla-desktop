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
  /** A gate lease refusal should be parked without repeating the quota notice. */
  quiet?: boolean;
  decision: Extract<QuotaGateDecision, { blocked: true }>;
  statusText: string;
}

interface ActiveQuotaWaitRefusal {
  providerId: string;
  kind: 'quota' | 'rate_limit';
  untilMs: number;
  reason: string;
  accountKey?: string;
  accountRef?: string;
  quiet: boolean;
}

interface AgentModelMetadata {
  provider?: string;
  model?: string;
  workerModelRoute?: { selected?: number; candidates?: Array<{ provider?: string }>; connections?: Record<string, string> };
  modelOverride?: { provider?: string; model?: string; connections?: Record<string, string> };
  agent?: { provider?: string; model?: string; status?: string; blocker_reason?: string };
  quotaWait?: {
    providerId?: string;
    accountRef?: string;
    untilMs?: number;
    reason?: string;
    quiet?: boolean;
    modelOverride?: { provider?: string; model?: string };
    agentModel?: { provider?: string; model?: string };
  };
}

/** Shared model-route, wait-state and durable-wait policy for quota parking. */
export class QuotaWaitParkingPolicy {
  static readonly MIN_WAIT_SECONDS = 60;
  static readonly MIN_RATE_LIMIT_WAIT_SECONDS = 20;
  static readonly QUOTA_RESUME_BUFFER_MS = 10 * 60_000;
  static readonly MAX_WAIT_SECONDS = 7 * 24 * 60 * 60;
  private readonly keys = new QuotaGateKey();
  private readonly formatter = new QuotaReasonFormatter();

  constructor(
    private readonly gate: ProviderQuotaGate = ProviderQuotaGateHolder.shared(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Checks the currently resolved route for secondary model work. This is a
   * read-only hint: route guesses must never become durable parking state.
   */
  async check(state: { metadata?: Record<string, unknown> }): Promise<QuotaWaitContext | undefined> {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    const providerId = this.providerFor(meta);
    if (!providerId) return undefined;
    const accountKey = this.accountKeyFor(meta, providerId) ?? await this.resolveActiveAccount(providerId);
    return this.contextFor(providerId, accountKey, this.gate.check(providerId, accountKey));
  }

  /**
   * Turns an actual chokepoint refusal into a parking context. Only this path
   * may be used to create a durable quotaWait marker.
   */
  async recordRefusal(state: { metadata?: Record<string, unknown> }, error: unknown): Promise<QuotaWaitContext | undefined> {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    const refusal = this.activeWaitRefusal(error);
    if (!refusal) return undefined;
    const providerId = refusal.providerId;
    const accountKey = refusal.accountKey
      ?? this.accountKeyFor(meta, providerId) ?? await this.resolveActiveAccount(providerId);
    const accountRef = refusal.accountRef ?? this.keys.accountRef(accountKey);
    const decision = this.activeRefusalDecision(providerId, accountRef, accountKey);
    const context = this.contextFor(providerId, accountKey, decision ?? { blocked: false }, accountRef);
    if (context) context.quiet = refusal.quiet;
    if (!context) this.clearState(state);
    return context;
  }

  /** Checks only a wait recorded after an actual refusal before admitting a graph turn. */
  async checkRecordedWait(state: { metadata?: Record<string, unknown> }): Promise<QuotaWaitContext | undefined> {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    const wait = meta.quotaWait;
    if (!wait) return undefined;
    if (!wait.providerId || !this.modelOverrideMatches(meta, wait.modelOverride) || !this.agentModelMatches(meta, wait.agentModel)) {
      this.clearState(state);
      return undefined;
    }

    const providerId = wait.providerId;
    const accountRef = wait.accountRef || undefined;
    let accountKey: string | undefined;
    if (accountRef) {
      accountKey = this.accountKeyFor(meta, providerId) ?? await this.resolveActiveAccount(providerId);
      // A different connected account means the human switched accounts: run.
      // An unreadable identity is not a switch; fall back to the provider-level
      // check below instead of clearing into another refused run.
      if (accountKey && this.keys.accountRef(accountKey) !== accountRef) {
        this.clearState(state);
        return undefined;
      }
    }

    // gate.check honors a provider-wide wait for an account as well as an
    // account wait, so a recorded refusal and the live gate always agree and a
    // still-blocked task can never be cleared into another refused run.
    const decision = this.gate.check(providerId, accountKey);
    if (!decision.blocked) {
      this.clearState(state);
      return undefined;
    }
    const context = this.contextFor(decision.providerId, accountKey, decision, accountRef);
    if (!context) {
      this.clearState(state);
      return undefined;
    }

    context.quiet = wait.quiet === true;

    wait.untilMs = decision.untilMs;
    wait.reason = decision.reason;
    meta.agent = { ...(meta.agent ?? {}), status: 'blocked', blocker_reason: context.statusText };
    return context;
  }

  /** Fast metadata-only route check for synchronous background writers. */
  checkKnownRoute(state: { metadata?: Record<string, unknown> }): QuotaWaitContext | undefined {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    const providerId = this.providerFor(meta);
    if (!providerId) return undefined;
    const accountKey = this.accountKeyFor(meta, providerId);
    return this.contextFor(providerId, accountKey, this.gate.check(providerId, accountKey));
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
    const now = this.now();
    const deadline = context.decision.kind === 'rate_limit'
      ? context.decision.untilMs
      : Math.min(context.decision.untilMs + QuotaWaitParkingPolicy.QUOTA_RESUME_BUFFER_MS,
        now + QuotaWaitParkingPolicy.MAX_WAIT_SECONDS * 1000);
    const minimum = context.decision.kind === 'rate_limit'
      ? QuotaWaitParkingPolicy.MIN_RATE_LIMIT_WAIT_SECONDS
      : QuotaWaitParkingPolicy.MIN_WAIT_SECONDS;
    const seconds = Math.max(minimum,
      Math.min(QuotaWaitParkingPolicy.MAX_WAIT_SECONDS, Math.ceil((deadline - now) / 1000)));
    return AgentWaitRequest.create(seconds, this.waitReason(context), new Date(this.now()));
  }

  static waitIdentity(reason: unknown): { providerId: string; accountRef?: string } | undefined {
    const match = typeof reason === 'string'
      ? reason.match(/\[quota-wait provider=([^\s\]]+) account=([^\]]+)\]/i)
      : undefined;
    if (!match) return undefined;
    return { providerId: decodeURIComponent(match[1]).toLowerCase(), ...(match[2] !== 'provider' ? { accountRef: match[2] } : {}) };
  }

  private contextFor(
    providerId: string,
    accountKey: string | undefined,
    decision: QuotaGateDecision,
    knownAccountRef?: string,
  ): QuotaWaitContext | undefined {
    if (!decision.blocked) return undefined;
    const normalizedProvider = decision.providerId || providerId;
    const accountRef = knownAccountRef ?? this.keys.accountRef(accountKey);
    const provider = this.formatter.providerLabel(normalizedProvider);
    const reset = this.formatter.localTime(decision.untilMs);
    const statusText = decision.kind === 'rate_limit'
      ? `Waiting for ${provider} rate limit to clear at ${reset}`
      : `Waiting for ${provider} quota reset at ${reset}`;
    return { providerId: normalizedProvider, ...(accountKey ? { accountKey } : {}), ...(accountRef ? { accountRef } : {}), decision, statusText };
  }

  private activeWaitRefusal(error: unknown): ActiveQuotaWaitRefusal | undefined {
    const seen = new Set<object>();
    let current = error;
    for (let depth = 0; current && depth < 8; depth++) {
      if (typeof current !== 'object' || seen.has(current)) break;
      seen.add(current);
      const refusal = current as {
        providerQuotaWaitActive?: unknown;
        waitKind?: unknown;
        providerId?: unknown;
        untilMs?: unknown;
        reason?: unknown;
        accountKey?: unknown;
        accountRef?: unknown;
        probing?: unknown;
        probeInProgress?: unknown;
        probeActive?: unknown;
      };
      if (refusal.providerQuotaWaitActive === true && typeof refusal.providerId === 'string'
          && (refusal.waitKind === 'quota' || refusal.waitKind === 'rate_limit')
          && typeof refusal.untilMs === 'number' && Number.isFinite(refusal.untilMs)
          && typeof refusal.reason === 'string') {
        const reason = refusal.reason.toLowerCase();
        return {
          providerId: refusal.providerId,
          kind: refusal.waitKind,
          untilMs: refusal.untilMs,
          reason: refusal.reason,
          ...(typeof refusal.accountKey === 'string' ? { accountKey: refusal.accountKey } : {}),
          ...(typeof refusal.accountRef === 'string' ? { accountRef: refusal.accountRef } : {}),
          quiet: refusal.probing === true || refusal.probeInProgress === true || refusal.probeActive === true
            || /probe.{0,24}(in progress|already active|leased)/.test(reason),
        };
      }
      current = (current as { cause?: unknown }).cause;
    }
    return undefined;
  }

  private activeRefusalDecision(
    providerId: string,
    accountRef: string | undefined,
    accountKey: string | undefined,
  ): Extract<QuotaGateDecision, { blocked: true }> | undefined {
    const provider = providerId.toLowerCase();
    const matching = this.gate.activeEntries()
      .filter(entry => entry.providerId.toLowerCase() === provider
        && (!accountRef || !entry.accountRef || entry.accountRef === accountRef))
      .sort((left, right) => Number(Boolean(right.accountRef)) - Number(Boolean(left.accountRef))
        || right.untilMs - left.untilMs);
    const entry = matching[0];
    if (!entry) return undefined;
    return {
      blocked: true,
      providerId: entry.providerId,
      kind: entry.kind,
      untilMs: entry.untilMs,
      reason: this.formatter.reason(entry),
      ...(accountKey ? { accountKey } : {}),
    };
  }

  private modelOverrideMatches(meta: AgentModelMetadata, recorded: { provider?: string; model?: string } | undefined): boolean {
    if (!recorded || typeof recorded !== 'object') return false;
    return recorded.provider === meta.modelOverride?.provider && recorded.model === meta.modelOverride?.model;
  }

  private agentModelMatches(meta: AgentModelMetadata, recorded: { provider?: string; model?: string } | undefined): boolean {
    if (!recorded || typeof recorded !== 'object') return false;
    return recorded.provider === meta.agent?.provider && recorded.model === meta.agent?.model;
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
