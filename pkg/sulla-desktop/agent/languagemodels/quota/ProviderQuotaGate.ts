// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { QuotaBackoffPolicy } from './QuotaBackoffPolicy';
import { QuotaFailureClassifier } from './QuotaFailureClassifier';
import { NodeQuotaGateTimer, SystemClock } from './QuotaGateClock';
import { QuotaGateKey } from './QuotaGateKey';
import { InMemoryQuotaGateStore } from './QuotaGateStore';
import { QuotaReasonFormatter } from './QuotaReasonFormatter';

import type { Clock, QuotaGateTimer, QuotaGateTimerHandle } from './QuotaGateClock';
import type { QuotaGateStore } from './QuotaGateStore';
import type {
  QuotaFailureClass, QuotaGateAdmission, QuotaGateClearCause, QuotaGateDecision, QuotaGateEntry, QuotaGateEvent,
  QuotaGateListener, QuotaGateProbeLease,
} from './QuotaGateTypes';

export interface QuotaGateLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface ProviderQuotaGateDeps {
  store?:      QuotaGateStore;
  clock?:      Clock;
  timer?:      QuotaGateTimer;
  policy?:     QuotaBackoffPolicy;
  classifier?: QuotaFailureClassifier;
  formatter?:  QuotaReasonFormatter;
  keys?:       QuotaGateKey;
  logger?:     QuotaGateLogger;
}

/**
 * Provider/account-wide gate in front of model runs. When a provider says an
 * account is out of quota (or rate limited), every run for that
 * provider/account waits here until the reset instead of re-launching.
 *
 * - check(): is a new run allowed right now?
 * - recordFailure(): classify a run failure; quota/rate limits start or extend a wait.
 * - recordSuccess(): a run worked; drop that key's backoff.
 * - clear(): a human switched provider/account or chose "try now".
 * - onChange(): 'blocked' once per new wait, 'updated' when it moves, 'cleared' when it ends.
 *
 * Waits are wall-clock epoch ms, persisted through the store, and re-checked
 * against the wall clock at least every minute, so Mac sleep or a clock
 * change can't strand a parked agent.
 */
export class ProviderQuotaGate {
  /** Longest single timer; expiry is re-derived from the wall clock on every tick. */
  static readonly RECHECK_MS = 60_000;
  /** A crashed or stalled half-open run releases its probe slot after this lease. */
  static readonly PROBE_TIMEOUT_MS = 3 * 60_000;
  /** Backoff memory after a wait ends; a failure after this long starts again at the first step. */
  static readonly ATTEMPT_MEMORY_MS = 60 * 60_000;

  private store: QuotaGateStore;
  private readonly clock: Clock;
  private readonly timer: QuotaGateTimer;
  private readonly policy: QuotaBackoffPolicy;
  private readonly classifier: QuotaFailureClassifier;
  private readonly formatter: QuotaReasonFormatter;
  private readonly keys: QuotaGateKey;
  private readonly logger: QuotaGateLogger;

  private readonly entries = new Map<string, QuotaGateEntry>();
  /** Half-open leases are process-local and deliberately never persisted. */
  private readonly probeLeases = new Map<string, QuotaGateProbeLease>();
  /** Keys whose current wait has been announced with 'blocked' and not yet 'cleared'. */
  private readonly announced = new Set<string>();
  /** Compact refusal diagnostics are coalesced across every caller using this process-wide gate. */
  private readonly lastRefusalLogAt = new Map<string, number>();
  private readonly listeners = new Set<QuotaGateListener>();
  private timerHandle: QuotaGateTimerHandle | undefined;
  private initializing: Promise<void> | undefined;
  private saving: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(deps: ProviderQuotaGateDeps = {}) {
    this.store = deps.store ?? new InMemoryQuotaGateStore();
    this.clock = deps.clock ?? new SystemClock();
    this.timer = deps.timer ?? new NodeQuotaGateTimer();
    this.policy = deps.policy ?? new QuotaBackoffPolicy();
    this.classifier = deps.classifier ?? new QuotaFailureClassifier();
    this.formatter = deps.formatter ?? new QuotaReasonFormatter();
    this.keys = deps.keys ?? new QuotaGateKey();
    this.logger = deps.logger ?? console;
  }

  /**
   * Loads persisted waits (dropping any already expired) and announces each
   * restored wait with 'blocked', so parking and the notice resume after a
   * restart. Safe to call more than once.
   */
  init(): Promise<void> {
    this.initializing ??= this.restoreSafely();
    return this.initializing;
  }

  /**
   * Moves a gate that was created before startup configured persistence onto
   * the persistent store. Saved waits are merged with the live ones (the later
   * end wins), the merged set is saved, and only waits not yet announced emit
   * 'blocked'.
   */
  adoptStore(store: QuotaGateStore): Promise<void> {
    this.store = store;
    this.initializing = this.restoreSafely();
    return this.initializing;
  }

  check(providerId: string, accountKey?: string, probeLease?: QuotaGateProbeLease): QuotaGateDecision {
    this.sweep();
    const provider = this.keys.normalizeProvider(providerId);
    const accountRef = this.keys.accountRef(accountKey);
    const now = this.clock.now();
    const active = this.matchingEntries(provider, accountRef)
      .filter((entry): entry is QuotaGateEntry => !!entry && entry.untilMs > now)
      .sort((left, right) => right.untilMs - left.untilMs)[0];
    if (active) return this.waitDecision(active, accountRef);
    const probingLeases = this.matchingProbeLeases(provider, accountRef);
    if (probeLease && probingLeases.some(lease => lease.token === probeLease.token && lease.untilMs > now)) {
      return { blocked: false };
    }
    const probing = probingLeases
      .sort((left, right) => right.untilMs - left.untilMs)[0];
    return probing ? this.probingDecision(probing, accountRef) : { blocked: false };
  }

  /** True for active waits, half-open backoff memory, or a current probe lease. */
  hasProviderState(providerId: string): boolean {
    this.sweep();
    const provider = this.keys.normalizeProvider(providerId);
    return [...this.entries.values()].some(entry => this.keys.normalizeProvider(entry.providerId) === provider) ||
      [...this.probeLeases.values()].some(lease => lease.providerId === provider);
  }

  /** Admit a normal run or atomically grant the sole half-open probe lease. */
  acquireProbe(providerId: string, accountKey?: string): QuotaGateAdmission {
    const decision = this.check(providerId, accountKey);
    if (decision.blocked) return { decision };

    const provider = this.keys.normalizeProvider(providerId);
    const accountRef = this.keys.accountRef(accountKey);
    const now = this.clock.now();
    const halfOpen = this.matchingEntries(provider, accountRef)
      .filter(entry => entry.untilMs <= now && now - entry.untilMs <= ProviderQuotaGate.ATTEMPT_MEMORY_MS)
      .sort((left, right) => right.untilMs - left.untilMs)[0];
    if (!halfOpen) return { decision: { blocked: false } };

    const key = this.keys.key(provider, halfOpen.accountRef);
    const probeLease: QuotaGateProbeLease = {
      token: Symbol('provider-quota-probe'),
      providerId: provider,
      ...(halfOpen.accountRef ? { accountRef: halfOpen.accountRef } : {}),
      kind: halfOpen.kind,
      untilMs: now + ProviderQuotaGate.PROBE_TIMEOUT_MS,
    };
    this.probeLeases.set(key, probeLease);
    return { decision: { blocked: false }, probeLease };
  }

  /** Release only the lease created by this run; an expired/replaced lease is untouched. */
  releaseProbe(probeLease: QuotaGateProbeLease): void {
    const key = this.keys.key(probeLease.providerId, probeLease.accountRef);
    if (this.probeLeases.get(key)?.token === probeLease.token) this.probeLeases.delete(key);
  }

  /** Allow at most one blocked-run diagnostic per provider per minute. */
  shouldLogRefusal(providerId: string): boolean {
    const key = this.keys.normalizeProvider(providerId);
    const now = this.clock.now();
    const last = this.lastRefusalLogAt.get(key);
    if (last !== undefined && now - last < 60_000) return false;
    this.lastRefusalLogAt.set(key, now);
    return true;
  }

  /**
   * Classify a run failure. Quota and rate limits start a wait for this
   * provider/account (or extend the current one); anything else is ignored.
   * Failures that land while a wait is already running (runs that were in
   * flight) never escalate the backoff; only a failed probe after the wait does.
   * Returns the gate's decision for this provider/account afterwards.
   */
  recordFailure(providerId: string, accountKey: string | undefined, error: unknown): QuotaGateDecision {
    const now = this.clock.now();
    const failure = this.classifier.classify(providerId, error, now);
    if (!failure) return this.check(providerId, accountKey);
    this.sweep();
    const accountRef = this.keys.accountRef(accountKey);
    const key = this.keys.key(providerId, accountRef);
    const existing = this.entries.get(key);
    if (existing && existing.untilMs > now) {
      this.extend(key, existing, failure, now);
    } else {
      this.start(key, providerId, accountRef, existing, failure, now);
    }
    return this.check(providerId, accountKey);
  }

  /** A run on this provider/account succeeded: end any wait and forget its backoff. */
  recordSuccess(providerId: string, accountKey?: string, probeAccountRef?: string): void {
    const accountRef = this.keys.accountRef(accountKey) ?? probeAccountRef;
    const targets = accountRef
      ? [this.keys.key(providerId, accountRef), this.keys.key(providerId)]
      : [this.keys.key(providerId)];
    let changed = false;
    for (const key of targets) {
      if (!this.entries.has(key)) continue;
      this.remove(key, 'success');
      changed = true;
    }
    if (changed) this.afterChange();
  }

  /**
   * A human action (switch provider/account, "try now"). With an account,
   * clears that account and the provider-wide wait; without one, clears every
   * wait for the provider.
   */
  clear(providerId: string, accountKey?: string): void {
    const accountRef = this.keys.accountRef(accountKey);
    const provider = this.keys.normalizeProvider(providerId);
    const targets = accountRef
      ? [this.keys.key(providerId, accountRef), this.keys.key(providerId)]
      : [...this.entries.values()].filter(entry => entry.providerId === provider).map(entry => this.keys.key(entry.providerId, entry.accountRef));
    let changed = false;
    for (const key of targets) {
      if (!this.entries.has(key)) continue;
      this.remove(key, 'human');
      changed = true;
    }
    if (changed) this.afterChange();
  }

  /** Subscribe to wait changes. Returns an unsubscribe function. */
  onChange(listener: QuotaGateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Re-derive every wait from the wall clock: ends expired waits (emitting
   * 'cleared') and repairs waits stranded by a backwards clock change. Runs
   * on every check and timer tick; call it on wake from sleep too.
   */
  sweep(): void {
    const now = this.clock.now();
    let changed = false;
    for (const [key, entry] of [...this.entries]) {
      if (now < entry.sinceMs) {
        // The clock went backwards past the start of this wait: keep its length, not its end time.
        const length = entry.untilMs - entry.sinceMs;
        this.entries.set(key, { ...entry, sinceMs: now, untilMs: now + length });
        changed = true;
        continue;
      }
      if (entry.untilMs > now) continue;
      if (this.announced.has(key)) {
        this.announced.delete(key);
        this.emit({ type: 'cleared', ...this.identity(entry), cause: 'expired' });
        changed = true;
      }
      if (now - entry.untilMs > ProviderQuotaGate.ATTEMPT_MEMORY_MS) {
        this.entries.delete(key);
        changed = true;
      }
    }
    for (const [key, lease] of this.probeLeases) {
      if (lease.untilMs <= now) this.probeLeases.delete(key);
    }
    if (changed) this.persist();
    if (changed || this.timerHandle === undefined) this.schedule();
  }

  /** Every wait still running, for a notice or diagnostics. */
  activeEntries(): QuotaGateEntry[] {
    const now = this.clock.now();
    return [...this.entries.values()].filter(entry => entry.untilMs > now).map(entry => ({ ...entry }));
  }

  /** Resolves once every pending save has been written. */
  flush(): Promise<void> {
    return this.saving;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timerHandle !== undefined) this.timer.clear(this.timerHandle);
    this.timerHandle = undefined;
    this.listeners.clear();
  }

  private async restore(): Promise<void> {
    let loaded: QuotaGateEntry[] = [];
    try {
      loaded = await this.store.load();
    } catch (error) {
      this.logger.warn('[ProviderQuotaGate] could not load saved quota waits', { error: String((error as Error)?.message ?? error) });
    }
    const now = this.clock.now();
    for (const saved of loaded) {
      if (!(saved.untilMs > now)) continue;
      const key = this.keys.key(saved.providerId, saved.accountRef);
      const current = this.entries.get(key);
      if (current && current.untilMs >= saved.untilMs) continue;
      const entry = { ...saved, providerId: this.keys.normalizeProvider(saved.providerId) };
      this.entries.set(key, entry);
      if (!this.announced.has(key)) {
        this.announced.add(key);
        this.emit({ type: 'blocked', ...this.identity(entry), kind: entry.kind, untilMs: entry.untilMs, reason: this.formatter.reason(entry) });
      }
    }
    // An empty first boot has nothing to persist. Still write when restoring
    // or pruning entries, and when a pre-startup in-memory gate is adopted.
    if (loaded.length || this.entries.size) this.afterChange();
    else this.schedule();
  }

  private start(
    key: string,
    providerId: string,
    accountRef: string | undefined,
    previous: QuotaGateEntry | undefined,
    failure: QuotaFailureClass,
    now: number,
  ): void {
    const continuing = previous && previous.kind === failure.kind &&
      now - previous.untilMs <= ProviderQuotaGate.ATTEMPT_MEMORY_MS;
    const attempts = previous && continuing ? previous.attempts + 1 : 1;
    const entry = this.entryFor(providerId, accountRef, failure, attempts, now, now);
    this.entries.set(key, entry);
    this.announced.add(key);
    this.emit({ type: 'blocked', ...this.identity(entry), kind: entry.kind, untilMs: entry.untilMs, reason: this.formatter.reason(entry) });
    this.afterChange();
  }

  /** A failure during a running wait: only a later end time or a quota replacing a rate limit moves it. */
  private extend(key: string, existing: QuotaGateEntry, failure: QuotaFailureClass, now: number): void {
    // A rate limit never shortens or replaces a running quota wait.
    if (existing.kind === 'quota' && failure.kind === 'rate_limit') return;
    const upgrade = existing.kind === 'rate_limit' && failure.kind === 'quota';
    const namesWait = failure.kind === 'quota'
      ? failure.notIncluded || failure.resetSeconds !== undefined
      : failure.retryAfterSeconds !== undefined;
    if (!upgrade && !namesWait) return;
    const attempts = upgrade ? 1 : existing.attempts;
    const candidate = this.entryFor(existing.providerId, existing.accountRef, failure, attempts, now, existing.sinceMs);
    if (!upgrade && candidate.untilMs <= existing.untilMs) return;
    const entry: QuotaGateEntry = upgrade ? { ...candidate, untilMs: Math.max(candidate.untilMs, existing.untilMs) } : candidate;
    this.entries.set(key, entry);
    this.announced.add(key);
    this.emit({ type: 'updated', ...this.identity(entry), kind: entry.kind, untilMs: entry.untilMs, reason: this.formatter.reason(entry) });
    this.afterChange();
  }

  private entryFor(
    providerId: string,
    accountRef: string | undefined,
    failure: QuotaFailureClass,
    attempts: number,
    now: number,
    sinceMs: number,
  ): QuotaGateEntry {
    const providerReset = failure.kind === 'quota'
      ? failure.resetSeconds !== undefined && !failure.notIncluded
      : failure.retryAfterSeconds !== undefined;
    return {
      providerId: this.keys.normalizeProvider(providerId),
      ...(accountRef ? { accountRef } : {}),
      kind:       failure.kind,
      ...(failure.code ? { code: failure.code } : {}),
      untilMs:    now + this.policy.waitMs(failure, attempts),
      attempts,
      sinceMs,
      providerReset,
      ...(failure.notIncluded ? { notIncluded: true } : {}),
    };
  }

  private remove(key: string, cause: QuotaGateClearCause): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    const wasAnnounced = this.announced.delete(key);
    if (wasAnnounced) this.emit({ type: 'cleared', ...this.identity(entry), cause });
  }

  /** Event identity: provider and hashed account only; raw account keys never leave the gate. */
  private identity(entry: QuotaGateEntry): { providerId: string; accountRef?: string } {
    return {
      providerId: entry.providerId,
      ...(entry.accountRef ? { accountRef: entry.accountRef } : {}),
    };
  }

  private matchingEntries(providerId: string, accountRef?: string): QuotaGateEntry[] {
    const provider = this.keys.normalizeProvider(providerId);
    return accountRef
      ? [this.entries.get(this.keys.key(provider, accountRef)), this.entries.get(this.keys.key(provider))]
        .filter((entry): entry is QuotaGateEntry => !!entry)
      : [...this.entries.values()].filter(entry => this.keys.normalizeProvider(entry.providerId) === provider);
  }

  private matchingProbeLeases(providerId: string, accountRef?: string): QuotaGateProbeLease[] {
    const provider = this.keys.normalizeProvider(providerId);
    return [...this.probeLeases.values()].filter(lease =>
      lease.providerId === provider && (!accountRef || !lease.accountRef || lease.accountRef === accountRef),
    );
  }

  private waitDecision(entry: QuotaGateEntry, accountRef?: string): Extract<QuotaGateDecision, { blocked: true }> {
    return {
      blocked: true,
      kind: entry.kind,
      untilMs: entry.untilMs,
      reason: this.formatter.reason(entry),
      providerId: entry.providerId,
      ...(accountRef ?? entry.accountRef ? { accountRef: accountRef ?? entry.accountRef } : {}),
    };
  }

  private probingDecision(probeLease: QuotaGateProbeLease, accountRef?: string): Extract<QuotaGateDecision, { blocked: true }> {
    return {
      blocked: true,
      kind: probeLease.kind,
      untilMs: probeLease.untilMs,
      reason: `A ${ probeLease.kind === 'quota' ? 'provider quota' : 'provider rate-limit' } probe is in progress; retry shortly.`,
      providerId: probeLease.providerId,
      ...(accountRef ?? probeLease.accountRef ? { accountRef: accountRef ?? probeLease.accountRef } : {}),
      probeInProgress: true,
    };
  }

  private async restoreSafely(): Promise<void> {
    try {
      await this.restore();
    } catch (error) {
      this.logger.warn('[ProviderQuotaGate] initialization failed; continuing with in-memory state', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private afterChange(): void {
    this.persist();
    this.schedule();
  }

  private persist(): void {
    const snapshot = [...this.entries.values()].map(entry => ({ ...entry }));
    this.saving = this.saving
      .then(() => this.store.save(snapshot))
      .catch((error) => {
        this.logger.warn('[ProviderQuotaGate] could not save quota waits', { error: String((error as Error)?.message ?? error) });
      });
  }

  /** One timer for the soonest announced wait, never longer than RECHECK_MS. */
  private schedule(): void {
    if (this.timerHandle !== undefined) this.timer.clear(this.timerHandle);
    this.timerHandle = undefined;
    if (this.disposed) return;
    const now = this.clock.now();
    let soonest = Number.POSITIVE_INFINITY;
    for (const key of this.announced) {
      const entry = this.entries.get(key);
      if (entry) soonest = Math.min(soonest, entry.untilMs);
    }
    if (!Number.isFinite(soonest)) return;
    const delay = Math.min(Math.max(soonest - now, 0), ProviderQuotaGate.RECHECK_MS);
    this.timerHandle = this.timer.set(() => {
      this.timerHandle = undefined;
      this.sweep();
    }, delay);
  }

  private emit(event: QuotaGateEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn('[ProviderQuotaGate] listener failed', { error: String((error as Error)?.message ?? error) });
      }
    }
  }
}
