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
  sinceMs?: number;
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
  /** The current gate lease expires at 3 minutes; retry a quiet lease refusal after that. */
  static readonly PROBE_RETRY_WAIT_SECONDS = 4 * 60;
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
    if (!providerId || !this.gate.hasProviderState(providerId)) return undefined;
    const accountKey = this.accountKeyFor(meta, providerId) ?? await this.resolveActiveAccount(providerId);
    return this.contextFor(providerId, accountKey, this.gate.check(providerId, accountKey));
  }

  /** Fast empty-gate check so normal secondary work avoids account resolution and an await. */
  hasProviderStateForRoute(state: { metadata?: Record<string, unknown> }): boolean {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    const providerId = this.providerFor(meta);
    return !!providerId && this.gate.hasProviderState(providerId);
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
    const accountKey = refusal.accountKey ?? this.accountKeyFor(meta, providerId)
      ?? (refusal.accountRef ? undefined : await this.resolveActiveAccount(providerId));
    const accountRef = refusal.accountRef ?? this.keys.accountRef(accountKey);
    const decision = this.activeRefusalDecision(providerId, accountRef, accountKey, refusal);
    const context = this.contextFor(providerId, accountKey, decision ?? { blocked: false }, accountRef);
    if (context) context.quiet = refusal.quiet;
    if (!context) this.clearState(state);
    return context;
  }

  /** Lets callers preserve the synchronous ordinary-error path. */
  hasActiveWaitRefusal(error: unknown): boolean {
    return this.activeWaitRefusal(error) !== undefined;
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

  /** Persists the quota-wait marker, notice episode, and blocked agent status on thread metadata. */
  recordWaitState(state: { metadata?: Record<string, unknown> }, context: QuotaWaitContext): { episode?: string; isNewEpisode: boolean } {
    const meta = (state.metadata ??= {}) as AgentModelMetadata & {
      quotaWaitNotice?: { episode?: string; at?: number };
    };
    const modelOverride = meta.modelOverride;
    const agentModel = meta.agent;
    const now = this.now();
    meta.quotaWait = {
      providerId: context.providerId,
      ...(context.accountRef ? { accountRef: context.accountRef } : {}),
      untilMs: context.decision.untilMs,
      reason: context.decision.reason,
      ...(context.quiet ? { quiet: true } : {}),
      modelOverride: {
        ...(typeof modelOverride?.provider === 'string' ? { provider: modelOverride.provider } : {}),
        ...(typeof modelOverride?.model === 'string' ? { model: modelOverride.model } : {}),
      },
      agentModel: {
        ...(typeof agentModel?.provider === 'string' ? { provider: agentModel.provider } : {}),
        ...(typeof agentModel?.model === 'string' ? { model: agentModel.model } : {}),
      },
    };
    let episode: string | undefined;
    let isNewEpisode = false;
    if (!context.quiet) {
      const previous = meta.quotaWaitNotice?.episode;
      episode = this.noticeEpisode(context, previous);
      isNewEpisode = previous !== episode;
      meta.quotaWaitNotice = { episode, at: now };
    }
    meta.agent = {
      ...(meta.agent ?? {}),
      status: 'blocked',
      blocker_reason: context.statusText,
      updatedAt: now,
    } as AgentModelMetadata['agent'] & { updatedAt: number };
    return { episode, isNewEpisode };
  }

  clearState(state: { metadata?: Record<string, unknown> }): void {
    const meta = (state.metadata ?? {}) as AgentModelMetadata;
    if (!meta.quotaWait) return;
    delete meta.quotaWait;
    delete (meta as AgentModelMetadata & { quotaWaitNotice?: unknown }).quotaWaitNotice;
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

  noticeEpisode(context: QuotaWaitContext, previousEpisode?: string): string {
    const identity = `${context.providerId.toLowerCase()}:${context.accountRef ?? 'provider'}`;
    const prefix = `${identity}:`;
    if (previousEpisode?.startsWith(prefix)) {
      const previousStart = Number(previousEpisode.slice(prefix.length));
      if (Number.isFinite(previousStart)) return previousEpisode;
    }
    return `${identity}:${context.sinceMs ?? context.decision.untilMs}`;
  }

  waitRequest(context: QuotaWaitContext): AgentWaitRequest {
    const now = this.now();
    if (context.quiet) {
      return AgentWaitRequest.create(QuotaWaitParkingPolicy.PROBE_RETRY_WAIT_SECONDS, this.waitReason(context), new Date(now));
    }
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
    const sinceMs = this.episodeStart(normalizedProvider, accountRef, decision.untilMs);
    const statusText = decision.kind === 'rate_limit'
      ? `Waiting for ${provider} rate limit to clear at ${reset}`
      : `Waiting for ${provider} quota reset at ${reset}`;
    return { providerId: normalizedProvider, ...(accountKey ? { accountKey } : {}), ...(accountRef ? { accountRef } : {}), sinceMs, decision, statusText };
  }

  private episodeStart(providerId: string, accountRef: string | undefined, fallback: number): number {
    const entry = this.gate.activeEntries()
      .filter(value => value.providerId.toLowerCase() === providerId.toLowerCase()
        && (!accountRef || !value.accountRef || value.accountRef === accountRef))
      .sort((left, right) => Number(Boolean(right.accountRef)) - Number(Boolean(left.accountRef))
        || right.untilMs - left.untilMs)[0];
    return entry?.sinceMs ?? fallback;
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
        probe?: unknown;
        probing?: unknown;
        probeInProgress?: unknown;
        probeActive?: unknown;
        probeLeaseActive?: unknown;
        probeWait?: unknown;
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
          quiet: refusal.probe === true || refusal.probing === true || refusal.probeInProgress === true
            || refusal.probeActive === true || refusal.probeLeaseActive === true || refusal.probeWait === true
            || /probe/.test(reason),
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
    refusal: ActiveQuotaWaitRefusal,
  ): Extract<QuotaGateDecision, { blocked: true }> | undefined {
    const provider = providerId.toLowerCase();
    if (accountKey && (!accountRef || this.keys.accountRef(accountKey) === accountRef)) {
      const decision = this.gate.check(providerId, accountKey);
      if (decision.blocked) return decision;
    }
    const matching = this.gate.activeEntries()
      .filter(entry => entry.providerId.toLowerCase() === provider
        && (!accountRef || !entry.accountRef || entry.accountRef === accountRef))
      .sort((left, right) => Number(Boolean(right.accountRef)) - Number(Boolean(left.accountRef))
        || right.untilMs - left.untilMs);
    const entry = matching[0];
    if (!entry) {
      // Probe refusals can outlive the expired quota entry in activeEntries;
      // their branded deadline is the in-memory lease's bounded retry time.
      if (!refusal.quiet) return undefined;
      return {
        blocked: true,
        providerId,
        kind: refusal.kind,
        untilMs: refusal.untilMs,
        reason: refusal.reason,
        ...(accountKey ? { accountKey } : {}),
      };
    }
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
