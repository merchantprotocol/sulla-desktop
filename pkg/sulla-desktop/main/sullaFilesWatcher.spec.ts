// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { once: vi.fn() } }));
vi.mock('@pkg/utils/startupTrace', () => ({ traceAsync: (_name:string, run:() => unknown) => run(), traceEvent: vi.fn() }));
vi.mock('./sullaFilesBootstrapFacade', () => ({ SullaFilesBootstrapFacade: class {} }));
vi.mock('./NativeSourceRevalidator', () => ({ NativeSourceRevalidator: class {} }));
vi.mock('./VaultFilesStartup', () => ({ VaultFilesStartup: class {} }));
vi.mock('./sullaFilesBoundedResponse', () => ({ boundedFilesResponseReader: { read: vi.fn() } }));
vi.mock('./sullaFilesMountManager', () => ({ getSullaFilesMountManager: vi.fn() }));
vi.mock('./sullaFilesNativeBroker', () => ({ SullaFilesNativeBroker: class {} }));
vi.mock('./sullaFilesSourceGateway', () => ({ getSullaFilesSourceGateway: vi.fn(), lockSullaFilesSourceGateway: vi.fn(), unlockSullaFilesSourceGateway: vi.fn() }));
vi.mock('./sullaFinderBadges', () => ({ FINDER_BADGE_MIN_INTERVAL_MS: 1 }));
vi.mock('./sullaUseCaseFiles', () => ({ SullaUseCaseFiles: class {} }));
vi.mock('./SullaUseCaseFilesRequest', () => ({ SullaUseCaseFilesRequest: class {} }));
vi.mock('@pkg/agent/useCases/UseCaseSuggestionCompositionRoot', () => ({ UseCaseSuggestionCompositionRoot: class {} }));
vi.mock('@pkg/agent/builtinSkills', () => ({ getBuiltinSkillSpecs: () => [] }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: {} }));
vi.mock('@pkg/agent/database/RedisClient', () => ({ redisClient: {} }));
vi.mock('@pkg/agent/useCases/UseCaseChangeBus', () => ({ RedisUseCaseChangeTransport: class {} }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: {} }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: console } }));
vi.mock('@pkg/utils/sullaFilesNativeSource', () => ({ sullaFilesNativeSourceRolloutRequested: () => false }));
vi.mock('@pkg/utils/sullaFilesPaths', () => ({ resolveSullaFilesUserRoot: () => ({ activePath: '/tmp/files' }) }));
vi.mock('./SullaFilesWatcherSupport', () => ({ DEFAULT_IGNORES: [], NATIVE_POLL_ACTIVE_MS: 1, NATIVE_POLL_IDLE_MAX_MS: 1, UNLOCK_RETRY_DELAYS_MS: [2_000, 5_000, 10_000], ignored: () => false }));
vi.mock('./SullaFilesWatcherRequestService', () => ({ SullaFilesWatcherRequestService: class {} }));
vi.mock('./SullaFilesWatcherTrackedRoots', () => ({ SullaFilesWatcherTrackedRoots: class {} }));
vi.mock('./SullaFilesWatcherOperations', () => ({ SullaFilesWatcherOperations: class {} }));

import { SullaFilesWatcher } from './sullaFilesWatcher';

describe('SullaFilesWatcher unlock generation', () => {
  it('starts a fresh unlock after a generation bump supersedes the in-flight run', async() => {
    // risk: availability — a new vault unlock must not keep joining an old generation's doomed promise.
    const watcher = Object.create(SullaFilesWatcher.prototype) as SullaFilesWatcher;
    let rejectFirst:(error:Error) => void = () => undefined;
    const oldRun = new Promise<void>((_resolve, reject) => { rejectFirst = reject });
    const generations:number[] = [];

    (watcher as any).lockGeneration = 1;
    (watcher as any).performEnsureUnlocked = vi.fn((generation:number) => {
      generations.push(generation);
      return generations.length === 1 ? oldRun : Promise.resolve();
    });

    const initial = (watcher as any).ensureUnlocked() as Promise<void>;

    (watcher as any).lockGeneration = 2;
    const replacement = (watcher as any).ensureUnlocked() as Promise<void>;
    rejectFirst(new Error('Files unlock was superseded'));

    await expect(initial).rejects.toThrow('Files unlock was superseded');
    await expect(replacement).resolves.toBeUndefined();
    expect(generations).toEqual([1, 2]);
  });

  it('retries a superseded unlock immediately without entering the backoff ladder', async() => {
    // risk: availability — startup unlock should not delay session restore behind retry backoff after a generation change.
    const watcher = Object.create(SullaFilesWatcher.prototype) as SullaFilesWatcher;
    const timeout = vi.spyOn(globalThis, 'setTimeout');

    (watcher as any).unlockRetryEpoch = 0;
    (watcher as any).stopped = false;
    (watcher as any).appUnlocked = vi.fn().mockResolvedValue(true);
    (watcher as any).unlockService = vi.fn()
      .mockRejectedValueOnce(new Error('Files unlock was superseded'))
      .mockResolvedValueOnce(undefined);

    try {
      await watcher.unlockServiceWithRetry();
      expect((watcher as any).unlockService).toHaveBeenCalledTimes(2);
      expect(timeout).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  it('distinguishes a superseded generation from genuine shutdown', () => {
    // risk: availability — generation invalidation is retried, while app quit remains a shutdown error.
    const watcher = Object.create(SullaFilesWatcher.prototype) as SullaFilesWatcher;
    (watcher as any).unlockPermitted = true;
    (watcher as any).lockGeneration = 3;
    (watcher as any).stopped = false;

    expect(() => (watcher as any).assertUnlockGeneration(2)).toThrow('Files unlock was superseded');
    (watcher as any).stopped = true;
    expect(() => (watcher as any).assertUnlockGeneration(3)).toThrow('Files is shutting down');
  });

  // Story: IPC callers using ensureUnlockedForRequest() transparently await a superseding boot unlock while unlockService()'s ensureUnlocked() still rejects and lock/shutdown still fail closed
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N11)
  // Catches: IPC document reads failing on boot unlock supersession, looping forever when locked/stopped, or breaking ensureUnlocked() rejection semantics
  it('ensureUnlockedForRequest awaits superseding unlock generations, fails closed on lock/shutdown, and caps hops', async() => {
    const watcher = Object.create(SullaFilesWatcher.prototype) as SullaFilesWatcher;
    (watcher as any).stopped = false;
    (watcher as any).unlockPermitted = true;

    let attempts = 0;
    (watcher as any).ensureUnlocked = vi.fn(async() => {
      attempts += 1;
      if (attempts <= 2) throw new Error('Files unlock was superseded');
    });

    await expect((watcher as any).ensureUnlockedForRequest()).resolves.toBeUndefined();
    expect(attempts).toBe(3);

    // Fails closed immediately when app is locked (unlockPermitted = false).
    (watcher as any).unlockPermitted = false;
    (watcher as any).ensureUnlocked = vi.fn().mockRejectedValue(new Error('Files unlock was superseded'));
    await expect((watcher as any).ensureUnlockedForRequest()).rejects.toThrow('Files unlock was superseded');
    expect((watcher as any).ensureUnlocked).toHaveBeenCalledTimes(1);

    // Fails closed immediately when shutting down (stopped = true).
    (watcher as any).unlockPermitted = true;
    (watcher as any).stopped = true;
    (watcher as any).ensureUnlocked = vi.fn().mockRejectedValue(new Error('Files unlock was superseded'));
    await expect((watcher as any).ensureUnlockedForRequest()).rejects.toThrow('Files unlock was superseded');
    expect((watcher as any).ensureUnlocked).toHaveBeenCalledTimes(1);

    // Bounded supersession hops prevent an infinite retry loop.
    (watcher as any).stopped = false;
    (watcher as any).unlockPermitted = true;
    (watcher as any).ensureUnlocked = vi.fn().mockRejectedValue(new Error('Files unlock was superseded'));
    await expect((watcher as any).ensureUnlockedForRequest()).rejects.toThrow('Files unlock was superseded');
    expect((watcher as any).ensureUnlocked).toHaveBeenCalledTimes(9);
  });

  it('reuses a fresh unlocked cache within TTL and bypasses it on force, expiry, or generation bump', async() => {
    // risk: availability & perf — per-request /healthz + revalidation storms must stop while forced/expired/rotated checks still re-verify immediately.
    vi.useFakeTimers();
    try {
      const watcher = Object.create(SullaFilesWatcher.prototype) as SullaFilesWatcher;
      let calls = 0;
      (watcher as any).lockGeneration = 1;
      (watcher as any).unlockPermitted = true;
      (watcher as any).stopped = false;
      (watcher as any).requireAppUnlocked = vi.fn().mockResolvedValue(undefined);
      (watcher as any).performEnsureUnlocked = vi.fn(async(generation:number) => {
        calls += 1;
        (watcher as any).unlockedCache = { generation, expiresAt: Date.now() + 10_000 };
      });

      await (watcher as any).ensureUnlocked();
      await (watcher as any).ensureUnlocked();
      await (watcher as any).ensureUnlocked();
      expect(calls).toBe(1);

      // Forced retry (401 / FILES_LOCKED) always bypasses the cache.
      await (watcher as any).ensureUnlocked(true);
      expect(calls).toBe(2);

      // Still cached within the new 10s TTL.
      await vi.advanceTimersByTimeAsync(9_999);
      await (watcher as any).ensureUnlocked();
      expect(calls).toBe(2);

      // TTL expiry re-runs performEnsureUnlocked().
      await vi.advanceTimersByTimeAsync(1);
      await (watcher as any).ensureUnlocked();
      expect(calls).toBe(3);

      // A generation bump invalidates the cached generation immediately.
      (watcher as any).lockGeneration = 2;
      await (watcher as any).ensureUnlocked();
      expect(calls).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed on cache hit and clears unlockedCache when the app vault locks out-of-band', async() => {
    const watcher = Object.create(SullaFilesWatcher.prototype) as SullaFilesWatcher;
    let calls = 0;

    (watcher as any).lockGeneration = 1;
    (watcher as any).unlockPermitted = true;
    (watcher as any).stopped = false;
    (watcher as any).appUnlocked = vi.fn().mockResolvedValue(false);
    (watcher as any).unlockedCache = { generation: 1, expiresAt: Date.now() + 10_000 };
    (watcher as any).performEnsureUnlocked = vi.fn(async(generation:number) => {
      calls += 1;
      (watcher as any).unlockedCache = { generation, expiresAt: Date.now() + 10_000 };
    });

    await expect((watcher as any).ensureUnlocked()).rejects.toThrow('Files is locked with the application');
    expect((watcher as any).unlockedCache).toBeUndefined();
    expect(calls).toBe(0);

    (watcher as any).appUnlocked = vi.fn().mockResolvedValue(true);
    await (watcher as any).ensureUnlocked();
    expect(calls).toBe(1);
  });

  it('invalidates unlockedCache in recoverAfterContainerRestart even when a recovery run is already in flight', async() => {
    const watcher = Object.create(SullaFilesWatcher.prototype) as SullaFilesWatcher;
    let resolveInFlight:() => void = () => undefined;
    const inFlight = new Promise<void>((resolve) => { resolveInFlight = resolve });
    const filesLocked = vi.fn();

    (watcher as any).filesRecoveryRun = inFlight;
    (watcher as any).startup = { filesLocked };
    (watcher as any).unlockedCache = { generation: 1, expiresAt: Date.now() + 10_000 };

    const returned = watcher.recoverAfterContainerRestart();
    let settled = false;

    void returned.then(() => { settled = true });
    await Promise.resolve();

    expect((watcher as any).unlockedCache).toBeUndefined();
    expect(filesLocked).not.toHaveBeenCalled();
    expect((watcher as any).filesRecoveryRun).toBe(inFlight);
    expect(settled).toBe(false);
    resolveInFlight();
    await returned;
    expect(settled).toBe(true);
  });

  it('clears unlockedCache in lockService and shutdown', async() => {
    const { getSullaFilesMountManager } = await import('./sullaFilesMountManager');

    vi.mocked(getSullaFilesMountManager).mockReturnValue({ stop: vi.fn().mockResolvedValue(undefined) } as any);

    const watcher = Object.create(SullaFilesWatcher.prototype) as SullaFilesWatcher;

    (watcher as any).unlockRetryEpoch = 0;
    (watcher as any).lockGeneration = 1;
    (watcher as any).unlockPermitted = true;
    (watcher as any).stopped = false;
    (watcher as any).unlockedCache = { generation: 1, expiresAt: Date.now() + 10_000 };
    (watcher as any).useCases = { stop: vi.fn() };
    (watcher as any).startup = { vaultLocked: vi.fn() };
    (watcher as any).nativeBroker = { suspendAndDrain: vi.fn().mockResolvedValue(undefined) };
    (watcher as any).filesRequests = { rawLocalRequest: vi.fn().mockResolvedValue({ ok: true }) };
    (watcher as any).bootstrap = { settled: vi.fn().mockResolvedValue(undefined) };
    (watcher as any).suggestionRoot = { stop: vi.fn() };
    (watcher as any).trackedRoots = { shutdown: vi.fn() };
    (watcher as any).operations = { stop: vi.fn() };

    await watcher.lockService();
    expect((watcher as any).unlockedCache).toBeUndefined();

    (watcher as any).unlockedCache = { generation: 2, expiresAt: Date.now() + 10_000 };
    (watcher as any).lockService = vi.fn().mockResolvedValue(undefined);
    await watcher.shutdown();
    expect((watcher as any).unlockedCache).toBeUndefined();
  });
});
