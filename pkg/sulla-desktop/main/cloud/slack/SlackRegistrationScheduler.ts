// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface SlackWorkspaceRegistrationSnapshot {
  accountId: string;
  registered: boolean;
  lastRegistrationError?: string;
}

export interface SlackRegistrationSchedulerTarget {
  registerConnectedWorkspaces(accountIds?: readonly string[], forceAccountIds?: ReadonlySet<string>): Promise<void>;
  registrationSnapshots(): SlackWorkspaceRegistrationSnapshot[];
  globalRegistrationFailure?(): string | undefined;
}

/** Debounces credential writes and self-heals transient Slack/Cloud registration failures. */
export class SlackRegistrationScheduler {
  static readonly CREDENTIAL_DEBOUNCE_MS = 1_500;
  static readonly RETRY_DELAYS_MS = [60_000, 120_000, 240_000, 480_000, 600_000] as const;
  static readonly MISSING_SECRET_RECHECK_MS = 600_000;
  private credentialDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retryStepByAccount = new Map<string, number>();
  private globalRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private globalRetryStep = 0;
  private readonly pendingAccounts = new Set<string>();
  private readonly pendingForcedAccounts = new Set<string>();
  private pendingAllAccounts = false;
  private inFlight: Promise<void> | null = null;
  private inFlightCoversAllAccounts = false;
  private stopped = false;
  private disposed = false;

  constructor(
    private readonly target: SlackRegistrationSchedulerTarget,
    private readonly onFailure: (error: unknown) => void = () => {},
  ) {}

  /** The runtime's first check covers credentials saved before it existed. */
  start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.stopped = false;
    this.pendingAllAccounts = true;
    return this.runPending();
  }

  /** Re-check all accounts when the Cloud channel starts or receives inbound work. */
  registerAll(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.stopped = false;
    if (this.credentialDebounceTimer) clearTimeout(this.credentialDebounceTimer);
    this.credentialDebounceTimer = null;
    // An all-accounts pass already running covers this request; only a partial pass needs a follow-up.
    if (this.inFlight && this.inFlightCoversAllAccounts && !this.stopped) return this.inFlight;
    this.pendingAllAccounts = true;
    return this.runPending();
  }

  /** Re-check all workspaces while respecting a stopped Cloud channel. */
  credentialsMayHaveChanged(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.pendingAllAccounts = true;
    return this.stopped ? Promise.resolve() : this.runPending();
  }

  /** Force the affected account past both success and failure caches after a saved credential. */
  credentialChanged(accountId: string): void {
    const normalizedAccountId = accountId.trim();
    if (this.disposed || !normalizedAccountId) return;
    this.clearRetry(normalizedAccountId);
    this.retryStepByAccount.delete(normalizedAccountId);
    this.pendingAccounts.add(normalizedAccountId);
    this.pendingForcedAccounts.add(normalizedAccountId);
    if (this.stopped) return;
    if (this.credentialDebounceTimer) clearTimeout(this.credentialDebounceTimer);
    this.credentialDebounceTimer = setTimeout(() => {
      this.credentialDebounceTimer = null;
      void this.runPending();
    }, SlackRegistrationScheduler.CREDENTIAL_DEBOUNCE_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.credentialDebounceTimer) clearTimeout(this.credentialDebounceTimer);
    this.credentialDebounceTimer = null;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    if (this.globalRetryTimer) clearTimeout(this.globalRetryTimer);
    this.globalRetryTimer = null;
    this.globalRetryStep = 0;
    this.retryStepByAccount.clear();
  }

  dispose(): void {
    this.stop();
    this.disposed = true;
  }

  private runPending(): Promise<void> {
    if (this.stopped || this.disposed) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    if (!this.pendingAllAccounts && this.pendingAccounts.size === 0) return Promise.resolve();

    const allAccounts = this.pendingAllAccounts;
    const accountIds = [...this.pendingAccounts];
    const forcedAccountIds = new Set(this.pendingForcedAccounts);
    this.pendingAllAccounts = false;
    this.pendingAccounts.clear();
    this.pendingForcedAccounts.clear();

    const registration = (async() => {
      try {
        await this.target.registerConnectedWorkspaces(allAccounts ? undefined : accountIds, forcedAccountIds);
      } catch (error) {
        try { this.onFailure(error) }
        catch { /* Logging or diagnostics must not break the scheduler. */ }
      }
      if (!this.stopped && !this.disposed) {
        try { this.scheduleRetries() }
        catch (error) {
          try { this.onFailure(error) }
          catch { /* Logging or diagnostics must not break the scheduler. */ }
        }
      }
    })();
    let run: Promise<void>;
    run = registration.then(() => {
      if (this.inFlight === run) this.inFlight = null;
      if (!this.stopped && !this.disposed && (this.pendingAllAccounts || this.pendingAccounts.size > 0)) {
        return this.runPending();
      }
    });
    this.inFlight = run;
    this.inFlightCoversAllAccounts = allAccounts;
    return run;
  }

  private scheduleRetries(): void {
    if (this.target.globalRegistrationFailure?.()) {
      for (const accountId of this.retryTimers.keys()) this.clearRetry(accountId);
      this.retryStepByAccount.clear();
      this.scheduleGlobalRetry();
      return;
    }
    if (this.globalRetryTimer) clearTimeout(this.globalRetryTimer);
    this.globalRetryTimer = null;
    this.globalRetryStep = 0;

    const snapshots = this.target.registrationSnapshots();
    const knownAccounts = new Set(snapshots.map(snapshot => snapshot.accountId));
    for (const accountId of this.retryTimers.keys()) {
      if (!knownAccounts.has(accountId)) this.clearRetry(accountId);
    }

    for (const snapshot of snapshots) {
      const reason = snapshot.lastRegistrationError;
      if (snapshot.registered && !reason) {
        this.clearRetry(snapshot.accountId);
        this.retryStepByAccount.delete(snapshot.accountId);
        continue;
      }
      if (reason === 'ownership_mismatch' || reason === 'workspace_claimed') {
        this.clearRetry(snapshot.accountId);
        this.retryStepByAccount.delete(snapshot.accountId);
        continue;
      }
      if (this.retryTimers.has(snapshot.accountId)) continue;
      if (reason === 'signing_secret_missing') {
        this.scheduleRetry(snapshot.accountId, SlackRegistrationScheduler.MISSING_SECRET_RECHECK_MS);
        continue;
      }
      const retryStep = this.retryStepByAccount.get(snapshot.accountId) ?? 0;
      const delay = SlackRegistrationScheduler.RETRY_DELAYS_MS[retryStep] ?? SlackRegistrationScheduler.RETRY_DELAYS_MS.at(-1)!;
      this.retryStepByAccount.set(snapshot.accountId, Math.min(retryStep + 1, SlackRegistrationScheduler.RETRY_DELAYS_MS.length - 1));
      this.scheduleRetry(snapshot.accountId, delay);
    }
  }

  private scheduleGlobalRetry(): void {
    if (this.stopped || this.disposed || this.globalRetryTimer) return;
    const delay = SlackRegistrationScheduler.RETRY_DELAYS_MS[this.globalRetryStep] ?? SlackRegistrationScheduler.RETRY_DELAYS_MS.at(-1)!;
    this.globalRetryStep = Math.min(this.globalRetryStep + 1, SlackRegistrationScheduler.RETRY_DELAYS_MS.length - 1);
    this.globalRetryTimer = setTimeout(() => {
      this.globalRetryTimer = null;
      if (this.stopped || this.disposed) return;
      this.pendingAllAccounts = true;
      void this.runPending();
    }, delay);
  }

  private scheduleRetry(accountId: string, delayMs: number): void {
    if (this.stopped || this.disposed || this.retryTimers.has(accountId)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(accountId);
      if (this.stopped || this.disposed) return;
      this.pendingAccounts.add(accountId);
      void this.runPending();
    }, delayMs);
    this.retryTimers.set(accountId, timer);
  }

  private clearRetry(accountId: string): void {
    const timer = this.retryTimers.get(accountId);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(accountId);
  }
}
