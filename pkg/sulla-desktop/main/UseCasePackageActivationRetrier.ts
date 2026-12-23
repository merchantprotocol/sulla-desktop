// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type UseCasePackageType = 'agents'|'skills'|'workflows'|'functions'|'recipes';

/** A package projection that needs the shared Files lock is still pending, not exhausted. */
export class UseCasePackageActivationLockUnavailableError extends Error {
  constructor() { super('Use Cases package activation lock is held by another projection') }
}

/** AI Models must resolve this package's publication mapping before another projection can succeed. */
export class UseCasePackageActivationRequiresOwnerResolutionError extends Error {}

/** The stable Files identity used for one runtime package projection. */
export class UseCasePackageIdentity {
  constructor(readonly type:UseCasePackageType, readonly slug:string) {}

  get key():string { return `${ this.type }/${ this.slug }` }

  static fromPath(value:unknown):UseCasePackageIdentity | undefined {
    if (typeof value !== 'string') return undefined;
    const path = value.startsWith('Sulla/Use Cases/') ? value.slice('Sulla/'.length) : value;
    const match = /^Use Cases\/(agents|skills|workflows|functions|recipes)\/([^/]+)(?:\/|$)/.exec(path);
    return match ? new UseCasePackageIdentity(match[1] as UseCasePackageType, match[2]) : undefined;
  }
}

interface PackageRetryEntry {
  operation: () => Promise<void>;
  retryCount: number;
  lockRetryCount: number;
  timer?:NodeJS.Timeout;
  running?:Promise<void>;
  rerunRequested:boolean;
}

export interface UseCasePackageActivationRetrierDependencies {
  random?: () => number;
  schedule?: (callback:() => void, delayMs:number) => NodeJS.Timeout;
  cancel?: (timer:NodeJS.Timeout) => void;
  log?: (message:string) => void;
}

/** Retries only failed packages; an event for an in-flight package queues one fresh projection. */
export class UseCasePackageActivationRetrier {
  private static readonly BASE_DELAY_MS = 2_000;
  private static readonly LOCK_RETRY_DELAY_MS = 1_000;
  private static readonly MAX_DELAY_MS = 60_000;
  private static readonly MAX_RETRIES = 6;
  private readonly entries = new Map<string,PackageRetryEntry>();
  private readonly exhausted = new Set<string>();
  private readonly random:() => number;
  private readonly schedule:(callback:() => void, delayMs:number) => NodeJS.Timeout;
  private readonly cancel:(timer:NodeJS.Timeout) => void;
  private readonly log:(message:string) => void;

  constructor(dependencies:UseCasePackageActivationRetrierDependencies = {}) {
    this.random = dependencies.random ?? Math.random;
    this.schedule = dependencies.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.cancel = dependencies.cancel ?? (timer => clearTimeout(timer));
    this.log = dependencies.log ?? (message => console.warn(message));
  }

  activate(identity:UseCasePackageIdentity, operation:() => Promise<void>):Promise<void> {
    // A fresh explicit Files event is the only signal that can reset a permanently failing package.
    this.exhausted.delete(identity.key);
    const entry = this.entry(identity, operation);
    entry.operation = operation;
    if (entry.running) {
      this.cancelTimer(entry);
      entry.retryCount = 0;
      entry.lockRetryCount = 0;
      entry.rerunRequested = true;
      return entry.running;
    }
    this.cancelTimer(entry);
    entry.retryCount = 0;
    entry.lockRetryCount = 0;
    return this.run(identity, entry);
  }

  retryAfterFailure(identity:UseCasePackageIdentity, operation:() => Promise<void>):void {
    if (this.exhausted.has(identity.key)) return;
    const entry = this.entry(identity, operation);
    entry.operation = operation;
    // A live run is already queued/in flight and will read the latest Files state.
    if (entry.running) return;
    this.scheduleRetry(identity, entry);
  }

  stop():void {
    for (const entry of this.entries.values()) this.cancelTimer(entry);
    this.entries.clear();
    this.exhausted.clear();
  }

  private entry(identity:UseCasePackageIdentity, operation:() => Promise<void>):PackageRetryEntry {
    const existing = this.entries.get(identity.key);
    if (existing) return existing;
    const created:PackageRetryEntry = { operation, retryCount:0, lockRetryCount:0, rerunRequested:false };
    this.entries.set(identity.key, created);
    return created;
  }

  private run(identity:UseCasePackageIdentity, entry:PackageRetryEntry):Promise<void> {
    if (entry.running) return entry.running;
    let running:Promise<void>;
    running = (async() => {
      while (true) {
        entry.rerunRequested = false;
        let failure:unknown;
        let failed = false;
        try { await entry.operation() } catch (error) { failed = true; failure = error }
        if (entry.rerunRequested) {
          entry.retryCount = 0;
          continue;
        }
        if (failed) {
          if (failure instanceof UseCasePackageActivationRequiresOwnerResolutionError) {
            this.cancelTimer(entry);
            if (this.entries.get(identity.key) === entry) this.entries.delete(identity.key);
            throw failure;
          }
          this.scheduleRetry(identity, entry, failure instanceof UseCasePackageActivationLockUnavailableError);
          throw failure;
        }
        this.cancelTimer(entry);
        if (this.entries.get(identity.key) === entry) this.entries.delete(identity.key);
        return;
      }
    })().finally(() => { if (entry.running === running) entry.running = undefined });
    entry.running = running;
    return running;
  }

  private scheduleRetry(identity:UseCasePackageIdentity, entry:PackageRetryEntry, waitForLock = false):void {
    if (entry.timer || this.entries.get(identity.key) !== entry) return;
    if (!waitForLock && entry.retryCount >= UseCasePackageActivationRetrier.MAX_RETRIES) {
      this.log(`[UseCases] ${ identity.key } activation exhausted ${ UseCasePackageActivationRetrier.MAX_RETRIES } retries; stopping until another event or restart`);
      this.entries.delete(identity.key);
      this.exhausted.add(identity.key);
      return;
    }
    const base = waitForLock
      ? UseCasePackageActivationRetrier.LOCK_RETRY_DELAY_MS
      : Math.min(UseCasePackageActivationRetrier.MAX_DELAY_MS,
        UseCasePackageActivationRetrier.BASE_DELAY_MS * 2 ** entry.retryCount);
    const delay = Math.round(base * (0.75 + this.random() * 0.5));
    const attempt = waitForLock ? ++entry.lockRetryCount : ++entry.retryCount;
    this.log(waitForLock
      ? `[UseCases] ${ identity.key } activation waiting for projection lock; retry ${ attempt } in ${ delay }ms`
      : `[UseCases] ${ identity.key } activation retry ${ attempt }/${ UseCasePackageActivationRetrier.MAX_RETRIES } in ${ delay }ms`);
    entry.timer = this.schedule(() => {
      entry.timer = undefined;
      void this.run(identity, entry).catch(() => undefined);
    }, delay);
    entry.timer.unref?.();
  }

  private cancelTimer(entry:PackageRetryEntry):void {
    if (!entry.timer) return;
    this.cancel(entry.timer);
    entry.timer = undefined;
  }
}
