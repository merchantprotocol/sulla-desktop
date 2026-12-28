// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { traceAsync, traceEvent } from '@pkg/utils/startupTrace';
import { EventEmitter } from 'node:events';

import type { VMExecutor } from '@pkg/backend/backend';
import { SULLA_FILES_GUEST_MOUNT_PATH, isGuestPathUsable, probeFilesAnchor } from '@pkg/backend/guestMountInfo';
import type { SullaFilesNativeRuntimeStatus } from '@pkg/utils/sullaFilesNativeSource';
import { sullaFilesNativeSourceGrant, sullaFilesNativeSourceRolloutRequested } from '@pkg/utils/sullaFilesNativeSource';
import Logging from '@pkg/utils/logging';
import { SullaFilesMountAdapterService } from './SullaFilesMountAdapterService';
import { SullaFilesMountCredentialService } from './SullaFilesMountCredentialService';
import { SullaFilesDeadMountRecoveryService } from './SullaFilesDeadMountRecoveryService';

const console = Logging.background;
const COMPOSE_FILE = '/tmp/sulla-docker-compose.yml';
const RUNTIME_ROOT = '/var/lib/sulla/files-fuse';
const TOKEN_FILE = `${ RUNTIME_ROOT }/token`;
const MOUNT_PATH = SULLA_FILES_GUEST_MOUNT_PATH;
const TOKEN_REFRESH_MS = 4 * 60_000;
/**
 * How often the token's wall-clock age is checked. A 4-minute setInterval alone left the
 * 5-minute capability expired for up to 4 minutes after host sleep (timers pause, expiry
 * does not), and every FUSE call answered EACCES after its 75s auth retry. A short check
 * re-mints within the FUSE retry window after wake.
 */
const TOKEN_FRESHNESS_CHECK_MS = 15_000;
const DISABLED_REASON = 'The Files mount is unavailable.';
const HEALTH_CHECK_MS = 60_000;
const MOUNT_PROBE_TIMEOUT_SECONDS = 15;
const MOUNT_UNRESPONSIVE_LIMIT = 3;
const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
const RETRY_STEADY_MS = 5 * 60_000;
/** Backoff for the n-th consecutive failed attempt (0-based): 5s, 10s, 20s, 40s, 60s, then every 5 minutes. */
export function sullaFilesMountRetryDelay(failures:number):number {
  return RETRY_DELAYS_MS[failures] ?? RETRY_STEADY_MS;
}

/** Re-runs the backend's guest preparation and brings dependent compose services up to date. */
export type SullaFilesGuestRecovery = () => Promise<void>;

export interface SullaFilesMountCredentials {
  token:        string;
}

export class SullaFilesMountManager extends EventEmitter {
  private executor?: VMExecutor;
  private credentialProvider?: () => Promise<SullaFilesMountCredentials>;
  private onTokenWritten?:() => void;
  private onMounted?:() => void;
  private refreshTimer?: NodeJS.Timeout;
  private healthTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private retryFailures = 0;
  private recoverGuest?: SullaFilesGuestRecovery;
  /** Files is unlocked and wants the mount; false while locked or shutting down. */
  private wanted = false;
  /** Bumped by lock/backend teardown so scheduled or in-flight attempts stand down. */
  private lifecycle = 0;
  private recovering = false;
  private lastLoggedFailure?: string;
  private operation?: Promise<void>;
  private credentialGeneration = 0;
  private guestPreparationFailure?: string;
  /** True only after the backend prepared the anchor and no probe has since contradicted it. */
  private guestAnchorConfirmed = false;
  private readonly credentialService = new SullaFilesMountCredentialService(
    () => this.executor, () => this.credentialProvider, () => this.credentialGeneration, TOKEN_FILE,
  );
  private readonly adapterService = new SullaFilesMountAdapterService(
    generation => this.credentialService.refresh(generation), () => { this.guestAnchorConfirmed = false },
  );
  private statusValue:SullaFilesNativeRuntimeStatus = {
    state: 'disabled', ready: false, generation: 0, sourceGrant: sullaFilesNativeSourceGrant(),
    reason: DISABLED_REASON,
  };

  status():SullaFilesNativeRuntimeStatus { return { ...this.statusValue } }

  configureGuest(executor:VMExecutor, recover?:SullaFilesGuestRecovery):void {
    if (this.executor && this.executor !== executor) this.clearGuest(this.executor);
    this.executor = executor;
    this.recoverGuest = recover;
    if (!sullaFilesNativeSourceRolloutRequested()) this.publish('disabled', DISABLED_REASON);
  }

  /**
   * Record the outcome of the backend's guest anchor preparation. A failure
   * leaves the adapter out of compose, so start() reports it instead of trying.
   */
  reportGuestPreparation(failureReason?:string):void {
    this.guestPreparationFailure = failureReason;
    this.guestAnchorConfirmed = !failureReason;
    if (!failureReason || !sullaFilesNativeSourceRolloutRequested()) return;
    this.publish('error', `The Files guest mount is unavailable: ${ failureReason }`);
    // A recovery attempt in flight schedules its own follow-up.
    if (!this.recovering) this.scheduleRetry(`The Files guest mount is unavailable: ${ failureReason }`);
  }

  clearGuest(executor:VMExecutor):void {
    if (this.executor === executor) {
      this.executor = undefined;
      this.recoverGuest = undefined;
      this.guestAnchorConfirmed = false;
      this.guestPreparationFailure = undefined;
      ++this.lifecycle;
      ++this.credentialGeneration;
      this.cancelRetry();
      this.clearRefresh();
      if (this.statusValue.ready) {
        this.publish(
          sullaFilesNativeSourceRolloutRequested() ? 'starting' : 'disabled',
          sullaFilesNativeSourceRolloutRequested() ? 'The guest backend is not ready for the Files mount.' : DISABLED_REASON,
        );
      }
    }
  }

  /**
   * Whether containers may bind the stable /mnt/sulla parent with rslave: the
   * backend confirmed our shared anchor (or the adapter above it) this
   * generation. Docker refuses rslave binds of a non-shared path, so callers
   * omit the bind otherwise and the container still starts.
   */
  guestMountAvailable():boolean {
    return this.guestAnchorConfirmed && !this.guestPreparationFailure;
  }

  async start(provider:() => Promise<SullaFilesMountCredentials>, onTokenWritten?:() => void, onMounted?:() => void):Promise<void> {
    if (!sullaFilesNativeSourceRolloutRequested()) {
      this.publish('disabled', DISABLED_REASON);
      return;
    }
    // Unlock (re)starts the schedule from the first, shortest delay.
    this.wanted = true;
    this.credentialProvider = provider;
    this.onTokenWritten = onTokenWritten;
    this.onMounted = onMounted;
    this.retryFailures = 0;
    this.cancelRetry();
    const lifecycle = this.lifecycle;

    traceEvent(`mount start requested (lifecycle ${ lifecycle })`);
    await traceAsync('mount start (queued+attempt)', () => this.serialize(() => this.attempt(lifecycle)));
  }

  /**
   * One serialized attempt to bring the mount up. Failures never escape: they
   * publish 'error' with a reason and schedule the next retry, so a failed
   * preparation or start never stays failed for the session.
   */
  private async attempt(lifecycle:number):Promise<void> {
    if (lifecycle !== this.lifecycle || !this.wanted || this.statusValue.ready) {
      traceEvent(`mount attempt skipped (lifecycle ${ lifecycle }/${ this.lifecycle }, wanted ${ this.wanted }, ready ${ this.statusValue.ready })`);
      return;
    }
    const provider = this.credentialProvider;

    try {
      if (!provider) throw new Error('Files mount credential custody is unavailable');
      if (this.guestPreparationFailure || !this.guestAnchorConfirmed) {
        if (!this.recoverGuest) {
          throw new Error(`The Files guest mount is unavailable: ${ this.guestPreparationFailure ?? 'the guest anchor is not prepared' }`);
        }
        this.recovering = true;
        try { await this.recoverGuest() } finally { this.recovering = false }
        if (lifecycle !== this.lifecycle) return;
        if (!this.guestMountAvailable()) {
          throw new Error(`The Files guest mount is unavailable: ${ this.guestPreparationFailure ?? 'the guest anchor is not prepared' }`);
        }
      }
      await this.startInternal(provider);
      if (lifecycle !== this.lifecycle) return;
      this.retryFailures = 0;
      if (this.lastLoggedFailure) console.log('[SullaFiles] Files guest mount recovered');
      this.lastLoggedFailure = undefined;
    } catch (error) {
      if (lifecycle !== this.lifecycle || !this.wanted) return;
      const reason = error instanceof Error ? error.message : String(error);

      if (this.statusValue.state !== 'error' || this.statusValue.reason !== reason) this.publish('error', reason);
      this.scheduleRetry(reason);
    }
  }

  private scheduleRetry(reason:string):void {
    if (!this.wanted || this.retryTimer) return;
    const delay = sullaFilesMountRetryDelay(this.retryFailures++);
    const lifecycle = this.lifecycle;

    if (reason !== this.lastLoggedFailure) {
      console.warn(`[SullaFiles] Files guest mount unavailable: ${ reason }; retrying in ${ Math.round(delay / 1000) }s`);
      this.lastLoggedFailure = reason;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      traceEvent(`mount retry timer fired (timer lifecycle ${ lifecycle }, current ${ this.lifecycle }, wanted ${ this.wanted })`);
      traceAsync('mount retry attempt', () => this.serialize(() => this.attempt(lifecycle))).catch(() => undefined);
    }, delay);
    this.retryTimer.unref?.();
    traceEvent(`mount retry scheduled in ${ Math.round(delay / 1000) }s`);
  }

  private cancelRetry():void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private async startInternal(provider:() => Promise<SullaFilesMountCredentials>):Promise<void> {
    const executor = this.executor;
    if (!executor) throw new Error('The guest backend is not ready for the Files mount.');
    this.credentialProvider = provider;
    const credentialGeneration = ++this.credentialGeneration;
    this.publish('starting');
    try {
      const recovery = new SullaFilesDeadMountRecoveryService(executor);
      // The health/recreate path must detach ENOTCONN before stopGuest probes
      // mountinfo or compose touches the poisoned bind. Fail closed if stat
      // still reports the dead mount after both lazy-unmount methods.
      await recovery.clearDeadMount();
      await traceAsync('mount: install runtime root', () => executor.execCommand({ root: true }, 'install', '-d', '-m', '0700', RUNTIME_ROOT));
      // Recover a stale adapter/mount before admitting a fresh generation.
      await traceAsync('mount: stop stale guest', () => this.stopGuest());
      if (await traceAsync('mount: classify anchor', () => this.adapterService.mountState(executor)) !== 'anchor') throw new Error('The Files propagation anchor is unavailable');
      await traceAsync('mount: refresh credentials', () => this.credentialService.refresh(credentialGeneration));
      this.onTokenWritten?.();
      await recovery.recreateAndReattach(async() => {
        await traceAsync('mount: compose up adapter', () => executor.execCommand(
          { root: true }, 'docker', 'compose', '-f', COMPOSE_FILE, '-p', 'sulla',
          'up', '-d', '--no-deps', '--force-recreate', 'sulla_files_fuse',
        ));
        await traceAsync('mount: wait for adapter', () => this.adapterService.waitForAdapter(executor, credentialGeneration));
        // Prove adapter health with a real Files-backed directory read.
        await executor.execCommand({}, 'sh', '-c', 'ls -A "$1" >/dev/null', 'sh', MOUNT_PATH);
      }, async() => {
        // Docker rslave binds capture the FUSE layer; reattach stale namespaces
        // after each adapter generation so long-lived jobs survive recreation.
        await this.adapterService.reattachStaleAgentMounts(executor).catch(error => {
          console.warn(`[SullaFiles] Could not reattach every running agent mount: ${ error instanceof Error ? error.message : String(error) }`);
        });
      });
      if (credentialGeneration !== this.credentialGeneration || this.executor !== executor) return;
      this.publish('ready', undefined, MOUNT_PATH);
      this.onMounted?.();
      this.armRefresh(credentialGeneration);
    } catch (error) {
      await this.stopGuest().catch(() => undefined);
      if (credentialGeneration === this.credentialGeneration) {
        this.publish('error', error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }

  async stop():Promise<void> {
    // Lock drains the mount: no further retries, and an attempt already in
    // flight finishes first (serialized) and then sees the new lifecycle.
    this.wanted = false;
    ++this.lifecycle;
    this.cancelRetry();
    await this.serialize(async() => {
      if (this.statusValue.state === 'disabled' && !this.executor) return;
      await this.stopInternal();
    });
  }

  private async stopInternal():Promise<void> {
    this.clearRefresh();
    ++this.credentialGeneration;
    this.publish('locking');
    try {
      await this.credentialService.settle();
      await this.stopGuest();
      this.credentialProvider = undefined;
      this.onTokenWritten = undefined;
      this.onMounted = undefined;
      this.publish(sullaFilesNativeSourceRolloutRequested() ? 'starting' : 'disabled',
        sullaFilesNativeSourceRolloutRequested() ? 'Files is locked; the guest mount is unavailable.' : DISABLED_REASON);
    } catch (error) {
      this.publish('error', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async stopGuest():Promise<void> {
    const executor = this.executor;
    if (!executor) return;
    await executor.execCommand(
      { root: true, expectFailure: true }, 'docker', 'compose', '-f', COMPOSE_FILE, '-p', 'sulla',
      'stop', '-t', '10', 'sulla_files_fuse',
    ).catch(() => undefined);
    // A daemon/container restart can leave more than one propagated FUSE
    // adapter stacked above the anchor. Drain every owned layer before a new
    // generation mounts; one unmount only reveals the next stacked adapter.
    for (let attempt = 0; attempt < 8 && await this.adapterService.mountState(executor) === 'adapter'; attempt++) {
      await executor.execCommand({ root: true, expectFailure: true }, 'fusermount3', '-u', MOUNT_PATH).catch(() => undefined);
      // fusermount3 ships with fuse3, which the guest may lack; root can
      // unmount a FUSE filesystem with plain (BusyBox or util-linux) umount.
      if (await this.adapterService.mountState(executor) === 'adapter') {
        await executor.execCommand({ root: true, expectFailure: true }, 'umount', MOUNT_PATH).catch(() => undefined);
      }
      // A dead adapter left behind by a killed container ("transport endpoint
      // is not connected") can refuse both; a lazy detach always clears it.
      if (await this.adapterService.mountState(executor) === 'adapter') {
        await executor.execCommand({ root: true, expectFailure: true }, 'umount', '-l', MOUNT_PATH).catch(() => undefined);
      }
    }
    const mountState = await this.adapterService.mountState(executor);
    await executor.execCommand(
      { root: true }, 'rm', '-f',
      TOKEN_FILE, `${ TOKEN_FILE }.new`,
    );
    if (mountState === 'adapter') throw new Error('The guest Files mount did not unmount cleanly');
    if (mountState === 'unexpected') throw new Error('An unexpected mount occupies the guest Files path');
  }

  private armRefresh(generation:number):void {
    this.clearRefresh();
    this.refreshTimer = setInterval(() => {
      this.credentialService.refreshIfStale(generation, TOKEN_REFRESH_MS).catch(error => {
        if (generation !== this.credentialGeneration) return;
        // A transient Files/API timeout does not invalidate an already-live
        // capability or mount. Retry on the next check; health probing is
        // responsible for deciding whether the mount itself has died.
        console.warn(`[SullaFiles] FUSE capability refresh failed; keeping the current mount: ${ error instanceof Error ? error.message : String(error) }`);
      });
    }, TOKEN_FRESHNESS_CHECK_MS);
    this.refreshTimer.unref?.();
    // Notice an adapter that disappears (container exit, external unmount).
    let probing = false;
    // One slow probe under write load is not a dead mount: restarting the adapter aborts in-flight
    // writes. Only a sustained run of unresponsive probes counts; a vanished mount still fails at once.
    let unresponsive = 0;
    this.healthTimer = setInterval(() => {
      const executor = this.executor;

      // A hung FUSE layer can stall a probe; never stack a second one on it.
      if (probing || !executor || generation !== this.credentialGeneration || !this.statusValue.ready) return;
      probing = true;
      // An unreadable mount table is not evidence the adapter is gone.
      probeFilesAnchor(executor, MOUNT_PATH).then(async(probe) => {
        if (probe.state !== 'adapter') {
          this.runtimeFailure(generation, 'The guest Files adapter mount disappeared');
          return;
        }
        if (await isGuestPathUsable(executor, MOUNT_PATH, MOUNT_PROBE_TIMEOUT_SECONDS)) {
          unresponsive = 0;
        } else if (++unresponsive >= MOUNT_UNRESPONSIVE_LIMIT) {
          unresponsive = 0;
          this.runtimeFailure(generation, 'The guest Files adapter mount is not responding');
        }
      }, () => undefined).finally(() => { probing = false });
    }, HEALTH_CHECK_MS);
    this.healthTimer.unref?.();
  }

  /** A live mount failed: drain what is left of it and recover on the retry schedule. */
  private runtimeFailure(generation:number, reason:string):void {
    this.serialize(async() => {
      if (generation !== this.credentialGeneration || !this.wanted) return;
      this.clearRefresh();
      ++this.credentialGeneration;
      await this.stopGuest().catch(() => undefined);
      this.publish('error', reason);
      this.scheduleRetry(reason);
    }).catch(() => undefined);
  }

  private clearRefresh():void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.refreshTimer = undefined;
    this.healthTimer = undefined;
  }

  private async serialize(action:() => Promise<void>):Promise<void> {
    const previous = this.operation?.catch(() => undefined) ?? Promise.resolve();
    const operation = previous.then(action);

    this.operation = operation;
    try { await operation } finally { if (this.operation === operation) this.operation = undefined; }
  }

  private publish(state:SullaFilesNativeRuntimeStatus['state'], reason?:string, mountPath?:string):void {
    this.statusValue = {
      state,
      ready: state === 'ready',
      generation: this.statusValue.generation + 1,
      sourceGrant: sullaFilesNativeSourceGrant(),
      ...(mountPath ? { mountPath } : {}),
      ...(reason ? { reason } : {}),
    };
    this.emit('changed', this.status());
  }
}

export class SullaFilesMountManagerProvider {
  private instance?:SullaFilesMountManager;
  resolve():SullaFilesMountManager {
    return this.instance ??= new SullaFilesMountManager();
  }
}
export const sullaFilesMountManagerProvider = new SullaFilesMountManagerProvider();
export function getSullaFilesMountManager():SullaFilesMountManager { return sullaFilesMountManagerProvider.resolve() }
