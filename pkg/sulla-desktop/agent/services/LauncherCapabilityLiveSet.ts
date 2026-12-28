// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { redisClient } from '@pkg/agent/database/RedisClient';

import type { CapabilityLifecycleLiveness } from '@pkg/runtime/capabilityToken';

import { LivenessProbeTimeout } from './LivenessProbeTimeout';

/** The few Redis commands the allowlist mirror needs. */
export interface LiveCapabilityKeyStore {
  set(key: string, value: string): Promise<unknown>;
  del(keys: string[]): Promise<unknown>;
  scan(cursor: string, ...args: string[]): Promise<[string, string[]]>;
  get?(key: string): Promise<string | null>;
}

/** Fires on every Redis connection that becomes ready (and once now if already ready). */
export interface RedisReadySource {
  onReady(listener: () => void): () => void;
}

export type MirrorLivenessCheck =
  | { readonly live: true }
  | { readonly live: false; readonly reason: 'not-in-memory' | 'missing-in-redis' | 'run-mismatch' }
  | { readonly live: 'unknown'; readonly error: string };

export interface LiveCapabilityOpenOptions {
  /**
   * Optional container-state probe called before `republish()` re-writes this
   * lifecycle's key to Redis. Returning `false` confirms the container is gone
   * or replaced so the old run is never re-published.
   */
  readonly isContainerAlive?: () => Promise<boolean | 'unknown'>;
  /** Called if `republish()` confirms the container is gone and drops its hold. */
  readonly onContainerGone?: () => void;
}

export interface RepublishTimerHandle {
  cancel(): void;
}

export interface RepublishTimerScheduler {
  schedule(delayMs: number, callback: () => void): RepublishTimerHandle;
}

export interface LauncherCapabilityLiveSetOptions {
  readonly republishBaseDelayMs?: number;
  readonly republishMaxDelayMs?:  number;
  readonly republishMaxAttempts?: number;
  readonly scheduler?:            RepublishTimerScheduler;
  /** Bounds each container probe so a Docker stall never blocks the mirror chain. */
  readonly probeTimeout?:         LivenessProbeTimeout;
}

class DefaultRepublishTimerScheduler implements RepublishTimerScheduler {
  schedule(delayMs: number, callback: () => void): RepublishTimerHandle {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  }
}

interface LiveCapabilityEntry {
  readonly run:               string;
  readonly isContainerAlive?: () => Promise<boolean | 'unknown'>;
  readonly onContainerGone?:  () => void;
}

/**
 * Which agent-container lifecycles are live, so their capability tokens are valid.
 *
 * A launcher or process-lease token carries its lifecycle as `jti` and dies with
 * the container: the launcher opens a hold when the container lifecycle
 * starts and releases it on lifecycle close (including the event-stream "gone"
 * path). Desktop verifiers read this in-process set. sulla-tools verifies out of
 * process, so every change is mirrored to Redis as `sulla:capability:live:<jti>`
 * whose value is the current run nonce.
 *
 * Redis is not persistent and a crashed Desktop never closes its lifecycles, so
 * on every Redis "ready" event the mirror is rebuilt from this set: all live
 * keys are deleted and the current ones written again. A Desktop restart starts
 * with an empty set, so tokens of the crashed process stop verifying the moment
 * the new process connects. Mirror writes are ordered through one chain so a
 * rebuild can never re-add a lifecycle that closed while it ran.
 *
 * A retained container keeps its jti from one run to the next, so liveness is
 * bound to the run as well: each lifecycle run opens with a fresh nonce that
 * its tokens carry as `lifecycle_run`, and only the most recently opened run
 * of a jti verifies. Tokens signed by an earlier run stay dead. A hold is
 * released with its own run, so an older run releasing late never withdraws a
 * newer one: its tokens already stopped verifying when the newer run opened.
 *
 * Only the main process starts container lifecycles, so only it may rebuild the
 * mirror, and it claims that with `ownMirror()` at startup. Renderers bundle
 * this module too, each with its own Redis connection and an always-empty set:
 * a rebuild there would delete the key of every running agent, and sulla-tools
 * would refuse all of their tool calls. Importing or constructing this class
 * must therefore never touch Redis.
 */
export class LauncherCapabilityLiveSet implements CapabilityLifecycleLiveness {
  static readonly KEY_PREFIX = 'sulla:capability:live:';
  static readonly DEFAULT_REPUBLISH_BASE_DELAY_MS = 500;
  static readonly DEFAULT_REPUBLISH_MAX_DELAY_MS = 15_000;
  static readonly DEFAULT_REPUBLISH_MAX_ATTEMPTS = 6;

  /** Current run nonce and optional container probe per live jti. */
  private readonly live = new Map<string, LiveCapabilityEntry>();
  private mirror: Promise<void> = Promise.resolve();
  private ownsMirror = false;
  private disposed = false;
  private unsubscribeReady?: () => void;
  private republishGeneration = 0;
  private republishRetryTimer?: RepublishTimerHandle;
  private readonly republishBaseDelayMs: number;
  private readonly republishMaxDelayMs: number;
  private readonly republishMaxAttempts: number;
  private readonly scheduler: RepublishTimerScheduler;
  private readonly probeTimeout: LivenessProbeTimeout;

  constructor(
    private readonly store: LiveCapabilityKeyStore,
    private readonly ready: RedisReadySource,
    private readonly log: { warn(message: string): void } = console,
    options: LauncherCapabilityLiveSetOptions = {},
  ) {
    this.republishBaseDelayMs = Math.max(1, options.republishBaseDelayMs ?? LauncherCapabilityLiveSet.DEFAULT_REPUBLISH_BASE_DELAY_MS);
    this.republishMaxDelayMs = Math.max(this.republishBaseDelayMs, options.republishMaxDelayMs ?? LauncherCapabilityLiveSet.DEFAULT_REPUBLISH_MAX_DELAY_MS);
    this.republishMaxAttempts = Math.max(1, Math.floor(options.republishMaxAttempts ?? LauncherCapabilityLiveSet.DEFAULT_REPUBLISH_MAX_ATTEMPTS));
    this.scheduler = options.scheduler ?? new DefaultRepublishTimerScheduler();
    this.probeTimeout = options.probeTimeout ?? new LivenessProbeTimeout();
  }

  /**
   * Claim the Redis mirror for this process: rebuild it on every Redis ready
   * event from now on (and once now if Redis is already ready). Main process
   * only, once at startup; repeat calls are no-ops.
   */
  ownMirror(): void {
    if (this.ownsMirror || this.disposed) return;
    this.ownsMirror = true;
    this.unsubscribeReady = this.ready.onReady(() => { void this.republish() });
  }

  /** Stop listening to Redis ready events and cancel any pending republish backoff timer. */
  dispose(): void {
    this.disposed = true;
    this.republishGeneration++;
    this.cancelRepublishRetry();
    this.unsubscribeReady?.();
    this.unsubscribeReady = undefined;
  }

  isLive(jti: string, run: string): boolean {
    return !!run && this.live.get(jti)?.run === run;
  }

  /** True while any run of `jti` holds its lifecycle open (cleanup must keep that container, R0). */
  hasLiveRun(jti: string): boolean {
    return !!jti && this.live.has(jti);
  }

  /**
   * Verify that `(jti, run)` is live both in the in-process set AND in the
   * Redis mirror with the exact same run nonce. Returns `{ live: 'unknown' }`
   * when Redis itself errors on read so callers can avoid triggering a
   * reconnect storm during a transient Redis outage.
   *
   * The read waits for every queued or in-flight mirror write first (open,
   * withdraw, Redis-ready rebuild), so a healthy run is never reported lost
   * just because the rebuild after a Redis restart has not reached it yet.
   * If the key is still missing while this run is current in memory and its
   * container is not confirmed gone, the key is written again for this same
   * run (healing a wiped mirror, never reviving an older run) and the run is
   * reported live. Only a confirmed-gone container reports `missing-in-redis`.
   */
  async verifyLiveInMirror(jti: string, run: string): Promise<MirrorLivenessCheck> {
    if (!this.isLive(jti, run)) {
      return { live: false, reason: 'not-in-memory' };
    }
    if (typeof this.store.get !== 'function') {
      return { live: true };
    }
    await this.mirror;
    if (!this.isLive(jti, run)) {
      return { live: false, reason: 'not-in-memory' };
    }
    let stored: string | null | undefined;
    try {
      stored = await this.store.get(this.key(jti));
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      return { live: 'unknown', error: detail };
    }
    if (stored === run) return { live: true };
    if (stored !== null && stored !== undefined) {
      return { live: false, reason: 'run-mismatch' };
    }
    return this.healMissingKey(jti, run);
  }

  /** The key of a run that is current in memory went missing from Redis (wiped mirror). */
  private async healMissingKey(jti: string, run: string): Promise<MirrorLivenessCheck> {
    const entry = this.live.get(jti);
    if (!entry || entry.run !== run) return { live: false, reason: 'not-in-memory' };
    const alive = entry.isContainerAlive
      ? await this.probeTimeout.run(() => entry.isContainerAlive!(), 'unknown' as const)
      : 'unknown' as const;
    if (this.live.get(jti)?.run !== run) return { live: false, reason: 'not-in-memory' };
    if (alive === false) return { live: false, reason: 'missing-in-redis' };
    try {
      await this.publish(jti, run);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      return { live: 'unknown', error: detail };
    }
    if (!this.isLive(jti, run)) return { live: false, reason: 'not-in-memory' };
    this.log.warn('[LauncherCapabilityLiveSet] re-wrote a missing live key for a current lifecycle run (mirror was wiped)');
    return { live: true };
  }

  /**
   * The lifecycle's container is starting; its tokens verify until the hold is
   * released. `published` resolves once the Redis mirror has the key and
   * rejects if that write fails: sulla-tools would refuse every token of this
   * run, so the lifecycle start must fail loudly instead of running crippled.
   */
  open(jti: string, run: string, options?: LiveCapabilityOpenOptions): LiveCapabilityHold {
    if (!run) throw new Error('A lifecycle run nonce is required');
    const changed = this.live.get(jti)?.run !== run;
    this.live.set(jti, {
      run,
      ...(options?.isContainerAlive ? { isContainerAlive: options.isContainerAlive } : {}),
      ...(options?.onContainerGone ? { onContainerGone: options.onContainerGone } : {}),
    });
    const published = changed ? this.publish(jti, run) : this.mirror;
    return new LiveCapabilityHold(jti, run, published, this);
  }

  /**
   * Called once per hold: that run ended, so its tokens stop verifying
   * everywhere. A run that is no longer the jti's current run was already
   * dead when the newer run opened, so it must not withdraw the newer one.
   */
  withdraw(jti: string, run: string): Promise<void> {
    if (this.live.get(jti)?.run !== run) return this.mirror;
    this.live.delete(jti);
    return this.enqueue(`withdraw ${ jti }`, async() => {
      // A newer run for the same jti may have opened while this delete waited in the chain.
      if (this.live.has(jti)) return;
      await this.store.del([this.key(jti)]);
    });
  }

  /**
   * Rebuild the Redis mirror from the in-process set. Runs on every Redis
   * ready event and retries with bounded exponential backoff if Redis is still
   * loading or temporarily unreachable.
   *
   * Ordering & safety:
   * - Runs on the single `mirror` promise chain so concurrent `open()` /
   *   `withdraw()` operations stay strictly ordered.
   * - Verifies optional container-liveness probes first (each bounded by a
   *   short timeout) and never re-publishes an old run whose container is
   *   confirmed gone/replaced. An unknown probe still writes the current
   *   run's key and schedules a retry that re-probes it.
   * - Writes live keys BEFORE deleting stale keys, and filters scanned keys
   *   against the current `this.live` map right before `del()`, so a live key
   *   is never transiently wiped and a racing `open()` is never deleted.
   */
  republish(): Promise<void> {
    if (this.disposed) return this.mirror;
    this.cancelRepublishRetry();
    const generation = ++this.republishGeneration;
    return this.enqueueRepublishAttempt(generation, 1);
  }

  private enqueueRepublishAttempt(generation: number, attempt: number): Promise<void> {
    this.mirror = this.mirror.then(async() => {
      if (this.disposed || generation !== this.republishGeneration) return;
      await this.performRepublish();
      if (generation === this.republishGeneration) {
        this.cancelRepublishRetry();
      }
    }).then(() => undefined, (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      if (this.disposed || generation !== this.republishGeneration) return;
      if (attempt < this.republishMaxAttempts) {
        const delayMs = Math.min(this.republishMaxDelayMs, this.republishBaseDelayMs * (2 ** (attempt - 1)));
        this.log.warn(`[LauncherCapabilityLiveSet] rebuild attempt ${ attempt }/${ this.republishMaxAttempts } failed (${ detail }); retrying in ${ delayMs }ms`);
        this.scheduleRepublishRetry(generation, attempt + 1, delayMs);
      } else {
        this.log.warn(`[LauncherCapabilityLiveSet] rebuild failed after ${ attempt } attempt(s) (${ detail }); next Redis ready or reuse check will self-heal`);
      }
    });
    return this.mirror;
  }

  private async performRepublish(): Promise<void> {
    const snapshot = [...this.live.entries()];
    let hasUnknownContainer = false;

    for (const [jti, entry] of snapshot) {
      if (this.live.get(jti)?.run !== entry.run) continue;
      if (entry.isContainerAlive) {
        // Bounded: a stalled Docker probe must never hold the single mirror chain.
        const alive = await this.probeTimeout.run(() => entry.isContainerAlive!(), 'unknown' as const);
        if (this.live.get(jti)?.run !== entry.run) continue;
        if (alive === false) {
          this.live.delete(jti);
          try { entry.onContainerGone?.() } catch { /* best-effort lifecycle close */ }
          continue;
        }
        // Unknown is not "gone": this run is still the current one in memory, so
        // writing its key is not a revival. Re-probe on the retry; drop only on confirmed gone.
        if (alive === 'unknown') hasUnknownContainer = true;
      }
      if (this.live.get(jti)?.run !== entry.run) continue;
      await this.store.set(this.key(jti), entry.run);
    }

    const scanned: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await this.store.scan(cursor, 'MATCH', `${ LauncherCapabilityLiveSet.KEY_PREFIX }*`, 'COUNT', '500');
      scanned.push(...keys);
      cursor = next;
    } while (cursor !== '0');

    // Only delete keys whose jti is NOT currently live in memory; re-checked
    // after scan finishes so an open() that raced with scan is never deleted.
    const stale = scanned.filter(redisKey => {
      if (!redisKey.startsWith(LauncherCapabilityLiveSet.KEY_PREFIX)) return false;
      const jti = redisKey.slice(LauncherCapabilityLiveSet.KEY_PREFIX.length);
      return !this.live.has(jti);
    });
    if (stale.length) await this.store.del(stale);

    if (hasUnknownContainer) {
      throw new Error('Container liveness could not be confirmed for all live lifecycles during rebuild');
    }
  }

  private scheduleRepublishRetry(generation: number, nextAttempt: number, delayMs: number): void {
    this.cancelRepublishRetry();
    this.republishRetryTimer = this.scheduler.schedule(delayMs, () => {
      this.republishRetryTimer = undefined;
      if (this.disposed || generation !== this.republishGeneration) return;
      void this.enqueueRepublishAttempt(generation, nextAttempt);
    });
  }

  private cancelRepublishRetry(): void {
    this.republishRetryTimer?.cancel();
    this.republishRetryTimer = undefined;
  }

  private key(jti: string): string {
    return `${ LauncherCapabilityLiveSet.KEY_PREFIX }${ jti }`;
  }

  /**
   * Ordered like every mirror write, but the caller sees the failure: the chain
   * itself still recovers so later writes and rebuilds keep running.
   */
  private publish(jti: string, run: string): Promise<void> {
    const result = this.mirror.then(async() => {
      // Skip if this run was already withdrawn or superseded while waiting in the chain.
      if (this.live.get(jti)?.run !== run) return;
      await this.store.set(this.key(jti), run);
    }).then(() => undefined, (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Agent container capability liveness could not be published to Redis (sulla-tools would refuse this container's tokens): ${ detail }`);
    });
    this.mirror = result.catch((error: unknown) => {
      this.log.warn(`[LauncherCapabilityLiveSet] publish ${ jti } failed: ${ error instanceof Error ? error.message : String(error) }`);
    });
    return result;
  }

  /** Withdraw failures never fail a lifecycle; the next Redis ready event rebuilds the mirror. */
  private enqueue(action: string, operation: () => Promise<unknown>): Promise<void> {
    this.mirror = this.mirror.then(operation).then(() => undefined, (error: unknown) => {
      this.log.warn(`[LauncherCapabilityLiveSet] ${ action } failed; Redis ready rebuilds it: ${ error instanceof Error ? error.message : String(error) }`);
    });
    return this.mirror;
  }
}

/** One lifecycle's claim on its jti. Releasing it more than once is a no-op. */
export class LiveCapabilityHold {
  private released = false;

  constructor(
    readonly jti: string,
    readonly run: string,
    readonly published: Promise<void>,
    private readonly owner: LauncherCapabilityLiveSet,
  ) {}

  release(): Promise<void> {
    if (this.released) return Promise.resolve();
    this.released = true;
    return this.owner.withdraw(this.jti, this.run);
  }
}

export const launcherCapabilityLiveSet = new LauncherCapabilityLiveSet(redisClient, redisClient);
