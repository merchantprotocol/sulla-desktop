// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import type pg from 'pg';

import { CatalogSyncService } from '../src/cloudRemote/catalogSync.js';
import {
  ACTIVE_BURST_WINDOW_MS,
  ACTIVE_POLL_INTERVAL_MS,
  DesktopRequestSyncService,
  IDLE_POLL_INTERVAL_MS,
} from '../src/cloudRemote/desktopRequests.js';
import type { CatalogCollectionRow, CatalogFileRow } from '../src/Repositories/CloudCatalogRepository.js';
import type { Config } from '../src/config.js';
import type { SharesService } from '../src/shares.js';
import type { Store } from '../src/store.js';

interface BrokerCall {
  path:         string;
  method:       string;
  body?:        unknown;
  contentType?: string;
}

interface BrokerResponse {
  status:  number;
  headers: Record<string, string>;
  body:    unknown;
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port:                 8792,
    databaseUrl:          'postgres://test:test@127.0.0.1:5432/test',
    chunkRoot:            '/tmp/test-chunks',
    dataRoot:             '/tmp/test-data',
    caseInsensitiveRoot:  false,
    capabilitySigningKey: '0'.repeat(32),
    mode:                 'desktop',
    deviceId:             'desktop-host-1',
    userId:               'user-1',
    cloudUrl:             'https://cloud.example.test',
    paused:               false,
    modelDir:             '/tmp/test-models',
    ...overrides,
  };
}

function createUnusedPool(): pg.Pool {
  return {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  } as unknown as pg.Pool;
}

describe('CatalogSyncService SHA-256 digest deduplication (Story C2)', () => {
  const activeServices: CatalogSyncService[] = [];

  afterEach(() => {
    while (activeServices.length) activeServices.pop()?.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function createHarness(options: {
    collections?: CatalogCollectionRow[];
    filesByCollection?: Record<string, CatalogFileRow[]>;
    isReady?: () => boolean;
    handler?: (call: BrokerCall) => Promise<BrokerResponse>;
  } = {}) {
    let collections = options.collections ?? [{ id: 'col-1', name: 'Documents' }];
    let filesByCollection = options.filesByCollection ?? {
      'col-1': [
        {
          id:         '11111111-1111-1111-1111-111111111111',
          path:       'notes/plan.md',
          mime:       'text/markdown',
          size:       128,
          updated_at: '2026-12-18T12:00:00.000Z',
        },
      ],
    };

    const calls: BrokerCall[] = [];
    const execute = vi.fn(async (
      path: string,
      method = 'GET',
      body?: unknown,
      contentType?: string,
    ): Promise<BrokerResponse> => {
      const call: BrokerCall = { path, method, body, contentType };
      calls.push(call);
      if (options.handler) return options.handler(call);
      return { status: 200, headers: {}, body: { ok: true } };
    });

    const service = new CatalogSyncService(
      createUnusedPool(),
      createTestConfig(),
      options.isReady ?? (() => true),
      {
        visibleCollections: vi.fn(async () => collections),
        visibleFiles:       vi.fn(async (collectionId: string) => filesByCollection[collectionId] ?? []),
      },
      { execute },
      'cloud-dev-1',
    );
    activeServices.push(service);

    return {
      service,
      calls,
      execute,
      setCollections(next: CatalogCollectionRow[]) { collections = next },
      setFiles(collectionId: string, next: CatalogFileRow[]) {
        filesByCollection = { ...filesByCollection, [collectionId]: next };
      },
    };
  }

  // risk: redundant cloud API traffic — identical snapshots must skip PUT while refreshing sync status and clearing stale errors
  it('pushes once on first sync, skips identical snapshots, refreshes status, and clears stale lastError', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    let shouldFailNextPut = false;
    const harness = createHarness({
      handler: async () => {
        if (shouldFailNextPut) {
          shouldFailNextPut = false;
          return { status: 500, headers: {}, body: { error: 'boom' } };
        }
        return { status: 200, headers: {}, body: { ok: true } };
      },
    });

    // 1. First sync pushes full snapshot (1 file + 2 folders: Documents and Documents/notes)
    const first = await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.calls[0].method).toBe('PUT');
    expect(harness.calls[0].path).toBe('/cloud-files/v1/catalog/cloud-dev-1');
    expect(harness.calls[0].contentType).toBe('application/json');
    const firstPayload = JSON.parse(String(harness.calls[0].body)) as { items: unknown[]; fullSnapshot: boolean };
    expect(firstPayload.fullSnapshot).toBe(true);
    expect(firstPayload.items).toHaveLength(3);
    expect(first.itemCount).toBe(3);
    expect(first.lastSyncAt).toBe('2026-12-18T12:00:00.000Z');
    expect(first.lastError).toBeUndefined();

    // 2. Subsequent identical sync skips PUT and refreshes lastSyncAt / itemCount
    vi.setSystemTime(new Date('2026-12-18T12:05:00.000Z'));
    const second = await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(second.itemCount).toBe(3);
    expect(second.lastSyncAt).toBe('2026-12-18T12:05:00.000Z');
    expect(second.lastError).toBeUndefined();

    // 3. Introduce a failing change to populate lastError while lastPushedDigest stays on the original snapshot
    const originalFiles = [{
      id:         '11111111-1111-1111-1111-111111111111',
      path:       'notes/plan.md',
      mime:       'text/markdown',
      size:       128,
      updated_at: '2026-12-18T12:00:00.000Z',
    }];
    harness.setFiles('col-1', [
      ...originalFiles,
      {
        id:         '22222222-2222-2222-2222-222222222222',
        path:       'notes/extra.md',
        mime:       'text/markdown',
        size:       64,
        updated_at: '2026-12-18T12:06:00.000Z',
      },
    ]);
    shouldFailNextPut = true;
    const failed = await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(2);
    expect(failed.lastError).toContain('500');

    // 4. Revert back to the already-pushed snapshot: dedupe hits and clears stale lastError without another PUT
    harness.setFiles('col-1', originalFiles);
    vi.setSystemTime(new Date('2026-12-18T12:10:00.000Z'));
    const recovered = await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(2);
    expect(recovered.lastError).toBeUndefined();
    expect(recovered.itemCount).toBe(3);
    expect(recovered.lastSyncAt).toBe('2026-12-18T12:10:00.000Z');
  });

  // risk: data accuracy — metadata or file list changes must invalidate the SHA-256 digest and trigger a new PUT
  it('triggers a new PUT when file metadata or membership changes, then dedupes again', async () => {
    const harness = createHarness();

    await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(1);

    // Mutate file metadata (size + updated_at)
    harness.setFiles('col-1', [
      {
        id:         '11111111-1111-1111-1111-111111111111',
        path:       'notes/plan.md',
        mime:       'text/markdown',
        size:       256,
        updated_at: '2026-12-18T13:00:00.000Z',
      },
    ]);

    const updated = await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(2);
    expect(updated.itemCount).toBe(3);

    // Repeat with the updated state -> deduped
    await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(2);
  });

  // risk: data accuracy — unsharing the last collection must push an empty snapshot once, then dedupe subsequent empty ticks
  it('pushes an empty catalog once and dedupes subsequent empty syncs', async () => {
    const harness = createHarness({ collections: [], filesByCollection: {} });

    const first = await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(harness.calls[0].body))).toEqual({ items: [], fullSnapshot: true });
    expect(first.itemCount).toBe(0);

    const second = await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(second.itemCount).toBe(0);
  });

  // risk: data accuracy — a failed PUT must never record lastPushedDigest so the next sync retries
  it('retries the same snapshot after a failed PUT without poisoning lastPushedDigest', async () => {
    let attempt = 0;
    const harness = createHarness({
      handler: async () => {
        attempt += 1;
        if (attempt === 1) return { status: 503, headers: {}, body: { error: 'unavailable' } };
        return { status: 200, headers: {}, body: { ok: true } };
      },
    });

    const first = await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(first.lastError).toContain('503');

    const second = await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(2);
    expect(second.lastError).toBeUndefined();
    expect(second.itemCount).toBe(3);

    // Once succeeded, the third identical sync dedupes
    await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(2);
  });

  // risk: lifecycle correctness — stop() must reset lastPushedDigest so restart forces a fresh push
  it('resets lastPushedDigest on stop() so the next sync pushes even when items are unchanged', async () => {
    const harness = createHarness();

    await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(1);

    harness.service.stop();

    await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(2);
  });

  // risk: race condition (MF-2) — an in-flight PUT resolving after stop() must not repopulate lastPushedDigest
  it('prevents an in-flight PUT resolving after stop() from repopulating lastPushedDigest', async () => {
    const firstPut = createDeferred<BrokerResponse>();
    let putCount = 0;
    const harness = createHarness({
      handler: async () => {
        putCount += 1;
        if (putCount === 1) return firstPut.promise;
        return { status: 200, headers: {}, body: { ok: true } };
      },
    });

    const inFlightSync = harness.service.syncNow();
    await vi.waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));

    // Stop while PUT #1 is still in-flight
    harness.service.stop();

    // Now resolve PUT #1 after stop()
    firstPut.resolve({ status: 200, headers: {}, body: { ok: true } });
    await inFlightSync;

    // Next sync with identical snapshot must still push because PUT #1's generation was invalidated by stop()
    await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(2);
  });

  // risk: privacy & readiness — protected paths are excluded from pushed snapshots and unready service never pushes
  it('filters protected paths from pushed items and skips pushing while not ready', async () => {
    let ready = false;
    const harness = createHarness({
      isReady: () => ready,
      filesByCollection: {
        'col-1': [
          {
            id:         '11111111-1111-1111-1111-111111111111',
            path:       'vault/master.key',
            mime:       'application/octet-stream',
            size:       32,
            updated_at: '2026-12-18T12:00:00.000Z',
          },
          {
            id:         '22222222-2222-2222-2222-222222222222',
            path:       'readme.md',
            mime:       'text/markdown',
            size:       42,
            updated_at: '2026-12-18T12:00:00.000Z',
          },
        ],
      },
    });

    await harness.service.syncNow();
    expect(harness.execute).not.toHaveBeenCalled();

    ready = true;
    await harness.service.syncNow();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(harness.calls[0].body)) as { items: Array<{ path: string }> };
    expect(payload.items.map(item => item.path)).not.toContain('Documents/vault/master.key');
    expect(payload.items.map(item => item.path)).toContain('Documents/readme.md');
  });
});

describe('DesktopRequestSyncService adaptive polling & race guards (Story C3)', () => {
  const activeServices: DesktopRequestSyncService[] = [];

  afterEach(() => {
    while (activeServices.length) activeServices.pop()?.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function createHarness(options: {
    handler?: (call: BrokerCall) => Promise<BrokerResponse>;
  } = {}) {
    const calls: BrokerCall[] = [];
    const execute = vi.fn(async (
      path: string,
      method = 'GET',
      body?: unknown,
      contentType?: string,
    ): Promise<BrokerResponse> => {
      const call: BrokerCall = { path, method, body, contentType };
      calls.push(call);
      if (options.handler) return options.handler(call);
      return { status: 200, headers: {}, body: { requests: [] } };
    });

    const createShare = vi.fn(async () => ({ id: 'share-link-1' }));
    const visibleFile = vi.fn(async (_userId: string, fileId: string) => ({
      id:   fileId,
      path: 'docs/report.pdf',
    }));

    const service = new DesktopRequestSyncService(
      createUnusedPool(),
      createTestConfig(),
      {} as unknown as Store,
      { create: createShare } as unknown as SharesService,
      { visibleFile },
      { execute },
      'cloud-dev-1',
    );
    activeServices.push(service);

    const getPollCount = () => calls.filter(
      call => call.method === 'GET' && call.path === '/cloud-files/v1/catalog/cloud-dev-1/desktop-requests',
    ).length;

    return { service, calls, execute, createShare, visibleFile, getPollCount };
  }

  // risk: redundant cloud API traffic — idle desktop must poll immediately on start, then every 30s (not 4s)
  it('polls immediately on start and every IDLE_POLL_INTERVAL_MS (30s) while idle', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    expect(IDLE_POLL_INTERVAL_MS).toBe(30_000);
    expect(ACTIVE_POLL_INTERVAL_MS).toBe(4_000);
    expect(ACTIVE_BURST_WINDOW_MS).toBe(120_000);

    const harness = createHarness();
    harness.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getPollCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS - 1);
    expect(harness.getPollCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(harness.getPollCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS);
    expect(harness.getPollCount()).toBe(3);
  });

  // risk: responsiveness & cost — active requests switch polling to 4s for exactly 120s (< boundary), then drop back to 30s idle
  it('switches to 4s active polling after seeing work and returns to 30s idle at the strict +120s boundary', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    let getCount = 0;
    const harness = createHarness({
      handler: async (call) => {
        if (call.method === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            return {
              status:  200,
              headers: {},
              body:    {
                requests: [
                  {
                    id:         'req-1',
                    kind:       'link',
                    catalogId:  'cf_11111111-1111-1111-1111-111111111111',
                    accessMode: 'view',
                  },
                ],
              },
            };
          }
          return { status: 200, headers: {}, body: { requests: [] } };
        }
        return { status: 200, headers: {}, body: { ok: true } };
      },
    });

    // t = 0: immediate poll returns 1 link request -> fulfills it and enters 120s active burst window
    harness.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getPollCount()).toBe(1);
    expect(harness.createShare).toHaveBeenCalledTimes(1);
    expect(harness.calls.some(
      call => call.method === 'POST' && call.path === '/cloud-files/v1/catalog/cloud-dev-1/desktop-requests/req-1/link',
    )).toBe(true);

    // Next poll fires at t = 4s (not 30s)
    await vi.advanceTimersByTimeAsync(ACTIVE_POLL_INTERVAL_MS - 1);
    expect(harness.getPollCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.getPollCount()).toBe(2);

    // Advance remaining 116s to t = 120s (29 more 4s ticks: 8s..120s -> total 31 GETs).
    // At t = 120_000, Date.now() < activeUntil (120_000 < 120_000) is false, so next delay is 30_000ms (t = 150s).
    await vi.advanceTimersByTimeAsync(ACTIVE_BURST_WINDOW_MS - ACTIVE_POLL_INTERVAL_MS);
    expect(harness.getPollCount()).toBe(31);

    // Confirm polling did NOT fire at +4s (t = 124s) or +29_999ms (t = 149_999ms)
    await vi.advanceTimersByTimeAsync(ACTIVE_POLL_INTERVAL_MS);
    expect(harness.getPollCount()).toBe(31);
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS - ACTIVE_POLL_INTERVAL_MS - 1);
    expect(harness.getPollCount()).toBe(31);

    // Fires cleanly at t = 150_000ms (back on 30s idle cadence)
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.getPollCount()).toBe(32);
  });

  // risk: reliability — a broker or network error during a tick must never stall subsequent polling
  it('continues scheduling ticks after broker or network errors', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    let attempt = 0;
    const harness = createHarness({
      handler: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('ECONNREFUSED');
        if (attempt === 2) return { status: 503, headers: {}, body: { error: 'service unavailable' } };
        return { status: 200, headers: {}, body: { requests: [] } };
      },
    });

    harness.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getPollCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS);
    expect(harness.getPollCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS);
    expect(harness.getPollCount()).toBe(3);
  });

  // risk: duplicate polling — calling start() twice must not create parallel polling loops
  it('ignores a second start() call so polling never doubles up', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    const harness = createHarness();
    harness.service.start();
    harness.service.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getPollCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS);
    expect(harness.getPollCount()).toBe(2);
  });

  // risk: resource leak — stop() must cancel pending timers and halt all further polling
  it('clears its pending timer on stop() and performs no further polls', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    const harness = createHarness();
    harness.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getPollCount()).toBe(1);

    harness.service.stop();
    await vi.advanceTimersByTimeAsync(ACTIVE_BURST_WINDOW_MS);
    expect(harness.getPollCount()).toBe(1);
  });

  // risk: race condition (MF-1) — stop() during an in-flight GET must abort fulfillment and schedule nothing
  it('aborts request fulfillment and schedules no follow-up when stop() runs during an in-flight GET', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    const firstGet = createDeferred<BrokerResponse>();
    const harness = createHarness({
      handler: async () => firstGet.promise,
    });

    harness.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getPollCount()).toBe(1);

    harness.service.stop();

    firstGet.resolve({
      status:  200,
      headers: {},
      body:    {
        requests: [
          {
            id:         'req-aborted',
            kind:       'link',
            catalogId:  'cf_11111111-1111-1111-1111-111111111111',
            accessMode: 'view',
          },
        ],
      },
    });
    await vi.advanceTimersByTimeAsync(ACTIVE_BURST_WINDOW_MS);

    expect(harness.createShare).not.toHaveBeenCalled();
    expect(harness.calls).toHaveLength(1);
    expect(harness.getPollCount()).toBe(1);
  });

  // risk: race condition (MF-1) — start() -> stop() -> start() during an in-flight GET drops stale results and resumes polling without stalling
  it('drops stale results and resumes polling cleanly on start -> stop -> start during an in-flight GET', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    const firstGet = createDeferred<BrokerResponse>();
    let getCount = 0;
    const harness = createHarness({
      handler: async (call) => {
        if (call.method === 'GET') {
          getCount += 1;
          if (getCount === 1) return firstGet.promise;
          return { status: 200, headers: {}, body: { requests: [] } };
        }
        return { status: 200, headers: {}, body: { ok: true } };
      },
    });

    // Generation 1 starts an in-flight GET
    harness.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getPollCount()).toBe(1);

    // Stop (gen 2) and immediately restart (gen 3) while gen 1's GET is still in-flight
    harness.service.stop();
    harness.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getPollCount()).toBe(1);

    // Resolve stale gen 1 GET with a pending request — must be dropped, and gen 3 must immediately schedule a catch-up poll
    firstGet.resolve({
      status:  200,
      headers: {},
      body:    {
        requests: [
          {
            id:         'req-stale',
            kind:       'link',
            catalogId:  'cf_11111111-1111-1111-1111-111111111111',
            accessMode: 'view',
          },
        ],
      },
    });

    // Advance 0ms to flush the immediate generation-mismatch catch-up timer
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.createShare).not.toHaveBeenCalled();
    expect(harness.getPollCount()).toBe(2);

    // Polling continues normally on the 30s idle cadence (no stall)
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS);
    expect(harness.getPollCount()).toBe(3);
  });
});
