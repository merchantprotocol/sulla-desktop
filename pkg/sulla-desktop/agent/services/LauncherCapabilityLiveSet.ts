// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { redisClient } from '@pkg/agent/database/RedisClient';

import type { CapabilityLifecycleLiveness } from '@pkg/runtime/capabilityToken';

/** The few Redis commands the allowlist mirror needs. */
export interface LiveCapabilityKeyStore {
  set(key: string, value: string): Promise<unknown>;
  del(keys: string[]): Promise<unknown>;
  scan(cursor: string, ...args: string[]): Promise<[string, string[]]>;
}

/** Fires on every Redis connection that becomes ready (and once now if already ready). */
export interface RedisReadySource {
  onReady(listener: () => void): () => void;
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
  /** Current run nonce per live jti. */
  private readonly live = new Map<string, string>();
  private mirror: Promise<void> = Promise.resolve();
  private ownsMirror = false;

  constructor(
    private readonly store: LiveCapabilityKeyStore,
    private readonly ready: RedisReadySource,
    private readonly log: { warn(message: string): void } = console,
  ) {}

  /**
   * Claim the Redis mirror for this process: rebuild it on every Redis ready
   * event from now on (and once now if Redis is already ready). Main process
   * only, once at startup; repeat calls are no-ops.
   */
  ownMirror(): void {
    if (this.ownsMirror) return;
    this.ownsMirror = true;
    this.ready.onReady(() => { void this.republish() });
  }

  isLive(jti: string, run: string): boolean {
    return !!run && this.live.get(jti) === run;
  }

  /**
   * The lifecycle's container is starting; its tokens verify until the hold is
   * released. `published` resolves once the Redis mirror has the key and
   * rejects if that write fails: sulla-tools would refuse every token of this
   * run, so the lifecycle start must fail loudly instead of running crippled.
   */
  open(jti: string, run: string): LiveCapabilityHold {
    if (!run) throw new Error('A lifecycle run nonce is required');
    const changed = this.live.get(jti) !== run;
    this.live.set(jti, run);
    const published = changed ? this.publish(jti, run) : this.mirror;
    return new LiveCapabilityHold(jti, run, published, this);
  }

  /**
   * Called once per hold: that run ended, so its tokens stop verifying
   * everywhere. A run that is no longer the jti's current run was already
   * dead when the newer run opened, so it must not withdraw the newer one.
   */
  withdraw(jti: string, run: string): Promise<void> {
    if (this.live.get(jti) !== run) return this.mirror;
    this.live.delete(jti);
    return this.enqueue(`withdraw ${ jti }`, () => this.store.del([this.key(jti)]));
  }

  /** Rebuild the Redis mirror from the in-process set. Runs on every Redis ready event. */
  republish(): Promise<void> {
    return this.enqueue('rebuild', async() => {
      const stale: string[] = [];
      let cursor = '0';
      do {
        const [next, keys] = await this.store.scan(cursor, 'MATCH', `${ LauncherCapabilityLiveSet.KEY_PREFIX }*`, 'COUNT', '500');
        stale.push(...keys);
        cursor = next;
      } while (cursor !== '0');
      if (stale.length) await this.store.del(stale);
      for (const [jti, run] of this.live) await this.store.set(this.key(jti), run);
    });
  }

  private key(jti: string): string {
    return `${ LauncherCapabilityLiveSet.KEY_PREFIX }${ jti }`;
  }

  /**
   * Ordered like every mirror write, but the caller sees the failure: the chain
   * itself still recovers so later writes and rebuilds keep running.
   */
  private publish(jti: string, run: string): Promise<void> {
    const result = this.mirror.then(() => this.store.set(this.key(jti), run)).then(() => undefined, (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Agent container capability liveness could not be published to Redis (sulla-tools would refuse this container's tokens): ${ detail }`);
    });
    this.mirror = result.catch((error: unknown) => {
      this.log.warn(`[LauncherCapabilityLiveSet] publish ${ jti } failed: ${ error instanceof Error ? error.message : String(error) }`);
    });
    return result;
  }

  /** Withdraw/rebuild failures never fail a lifecycle; the next Redis ready event rebuilds the mirror. */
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
