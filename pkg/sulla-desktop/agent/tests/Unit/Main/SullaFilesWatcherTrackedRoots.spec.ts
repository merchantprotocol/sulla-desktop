// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settingsStore = vi.hoisted(() => new Map<string, unknown>());
const settingsSet = vi.hoisted(() => vi.fn(async(key:string, value:unknown) => {
  settingsStore.set(key, value);
}));
const settingsGet = vi.hoisted(() => vi.fn(async(key:string, fallback:unknown) => {
  return settingsStore.has(key) ? settingsStore.get(key) : fallback;
}));

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: settingsGet,
    set: settingsSet,
  },
}));
vi.mock('@pkg/utils/logging', () => ({
  default: {
    background: {
      warn:  vi.fn(),
      debug: vi.fn(),
      info:  vi.fn(),
      error: vi.fn(),
    },
  },
}));

import { SullaFilesWatcherTrackedRoots } from '@pkg/main/SullaFilesWatcherTrackedRoots';

interface RecordedScanState {
  state:        'scanning' | 'idle' | 'error';
  pendingFiles: number;
  lastError?:   string;
}

describe('SullaFilesWatcherTrackedRoots scan resilience', () => {
  let tempRoot:string;

  beforeEach(() => {
    settingsStore.clear();
    settingsSet.mockClear();
    settingsGet.mockClear();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-tracked-roots-'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function createHarness(uploadHandler:(relative:string) => Response | Promise<Response>) {
    const scanStates:RecordedScanState[] = [];
    const uploadedPaths:string[] = [];
    const refreshFinderBadges = vi.fn().mockResolvedValue(undefined);
    const requestFiles = vi.fn(async(endpoint:string) => {
      if (endpoint.startsWith('/v1/files?')) {
        return new Response(JSON.stringify([]), {
          status:  200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const parsed = new URL(endpoint, 'http://local');
      const relative = parsed.searchParams.get('path') ?? '';

      uploadedPaths.push(relative);
      return uploadHandler(relative);
    });
    const rawLocalRequest = vi.fn(async(endpoint:string, init?:RequestInit) => {
      if (endpoint.endsWith('/scan-state') && typeof init?.body === 'string') {
        scanStates.push(JSON.parse(init.body) as RecordedScanState);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status:  200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const watcher = new SullaFilesWatcherTrackedRoots({
      filesRequests: { rawLocalRequest } as any,
      rootStatuses:  vi.fn().mockResolvedValue([{
        id:           'root-1',
        name:         'Root 1',
        collectionId: 'col-1',
        paused:       false,
        exclusions:   [],
      }]),
      requestFiles,
      refreshFinderBadges,
      clearBadge: vi.fn(),
    });

    return { watcher, scanStates, uploadedPaths, refreshFinderBadges, requestFiles };
  }

  function okUpload(versionId:string):Response {
    return new Response(JSON.stringify({ current_version_id: versionId }), {
      status:  200,
      headers: { 'content-type': 'application/json' },
    });
  }

  it('isolates per-file 428 errors with response body, persists uploaded fingerprints, and reports error instead of idle', async() => {
    fs.writeFileSync(path.join(tempRoot, 'a.txt'), 'alpha');
    fs.writeFileSync(path.join(tempRoot, 'b.txt'), 'bravo');
    fs.writeFileSync(path.join(tempRoot, 'c.txt'), 'charlie');

    const { watcher, scanStates, uploadedPaths, refreshFinderBadges } = createHarness((relative) => {
      if (relative === 'b.txt') {
        return new Response('{"error":"precondition_required","detail":"baseVersionId mismatch"}', { status: 428 });
      }
      return okUpload(`v-${ relative }`);
    });

    await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);

    expect(uploadedPaths.sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(settingsSet).toHaveBeenCalledTimes(1);
    const persisted = settingsStore.get('sullaFilesRootFingerprints') as Record<string, string>;

    expect(Object.keys(persisted).sort()).toEqual(['root-1:a.txt', 'root-1:c.txt']);
    expect(refreshFinderBadges).toHaveBeenCalledTimes(1);

    const terminal = scanStates[scanStates.length - 1];

    expect(terminal.state).toBe('error');
    expect(terminal.lastError).toContain('428');
    expect(terminal.lastError).toContain('baseVersionId mismatch');
  });

  it('skips unchanged failed files via negative cache, retries on change, and clears deleted entries', async() => {
    fs.writeFileSync(path.join(tempRoot, 'a.txt'), 'alpha');
    fs.writeFileSync(path.join(tempRoot, 'b.txt'), 'bravo');

    let failB = true;
    let failGone = true;
    const { watcher, scanStates, uploadedPaths } = createHarness((relative) => {
      if ((relative === 'b.txt' && failB) || (relative === 'gone.txt' && failGone)) {
        return new Response('conflict detail', { status: 428 });
      }
      return okUpload(`v-${ relative }`);
    });

    await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);
    expect(uploadedPaths.sort()).toEqual(['a.txt', 'b.txt']);
    expect(scanStates[scanStates.length - 1].state).toBe('error');

    // Second scan with b.txt unchanged must not re-upload b.txt, while still reporting error.
    uploadedPaths.length = 0;
    await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);
    expect(uploadedPaths).not.toContain('b.txt');
    expect(scanStates[scanStates.length - 1].state).toBe('error');
    expect(scanStates[scanStates.length - 1].lastError).toContain('conflict detail');

    // Updating b.txt invalidates its cached failure stamp and retries cleanly to idle.
    failB = false;
    uploadedPaths.length = 0;
    fs.writeFileSync(path.join(tempRoot, 'b.txt'), 'bravo updated');
    await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);
    expect(uploadedPaths).toContain('b.txt');
    expect(scanStates[scanStates.length - 1].state).toBe('idle');
    const persisted = settingsStore.get('sullaFilesRootFingerprints') as Record<string, string>;

    expect(persisted['root-1:b.txt']).toBeTruthy();

    // Deleting a cached-failure file prunes it so subsequent scans return idle.
    fs.writeFileSync(path.join(tempRoot, 'gone.txt'), 'temp');
    failGone = true;
    await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);
    expect((watcher as any).failedFileStamps.has('root-1:gone.txt')).toBe(true);
    expect(scanStates[scanStates.length - 1].state).toBe('error');
    fs.unlinkSync(path.join(tempRoot, 'gone.txt'));
    await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);
    expect((watcher as any).failedFileStamps.has('root-1:gone.txt')).toBe(false);
    expect(scanStates[scanStates.length - 1].state).toBe('idle');
  });

  it('aborts immediately on systemic 503 while still persisting earlier uploaded fingerprints', async() => {
    fs.writeFileSync(path.join(tempRoot, '01-a.txt'), 'alpha');
    fs.writeFileSync(path.join(tempRoot, '02-b.txt'), 'bravo');
    fs.writeFileSync(path.join(tempRoot, '03-c.txt'), 'charlie');

    const { watcher, scanStates, uploadedPaths } = createHarness((relative) => {
      if (relative === '02-b.txt') {
        return new Response('FILES_LOCKED', { status: 503 });
      }
      return okUpload(`v-${ relative }`);
    });

    await expect((watcher as any).scanBrokeredRootNow('root-1', tempRoot)).rejects.toThrow('503');
    expect(uploadedPaths).toContain('01-a.txt');
    expect(uploadedPaths).toContain('02-b.txt');
    expect(uploadedPaths).not.toContain('03-c.txt');
    expect(settingsSet).toHaveBeenCalledTimes(1);
    const persisted = settingsStore.get('sullaFilesRootFingerprints') as Record<string, string>;

    expect(Object.keys(persisted)).toEqual(['root-1:01-a.txt']);
    expect(scanStates[scanStates.length - 1].state).toBe('error');
    expect(scanStates[scanStates.length - 1].lastError).toContain('FILES_LOCKED');
  });

  it('aborts after 25 consecutive per-file failures', async() => {
    for (let index = 0; index < 30; index++) {
      const padded = String(index).padStart(2, '0');

      fs.writeFileSync(path.join(tempRoot, `file-${ padded }.txt`), `content-${ padded }`);
    }

    const { watcher, uploadedPaths } = createHarness(() => new Response('locked version', { status: 428 }));

    await expect((watcher as any).scanBrokeredRootNow('root-1', tempRoot)).rejects.toThrow('25 consecutive file failures');
    expect(uploadedPaths).toHaveLength(25);
  });

  it('isolates subdirectory readdir ENOENT and EACCES without aborting sibling files', async() => {
    const vanishDir = path.join(tempRoot, 'vanish');
    const lockedDir = path.join(tempRoot, 'locked');

    fs.mkdirSync(vanishDir);
    fs.mkdirSync(lockedDir);
    fs.writeFileSync(path.join(tempRoot, 'ok.txt'), 'ok');

    const realReaddir = fs.promises.readdir.bind(fs.promises);
    const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation((async(dirPath: fs.PathLike, options: unknown) => {
      if (String(dirPath) === vanishDir) {
        const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

        throw err;
      }
      if (String(dirPath) === lockedDir) {
        const err = Object.assign(new Error('EACCES'), { code: 'EACCES' });

        throw err;
      }
      return realReaddir(dirPath, options as any);
    }) as any);

    try {
      const { watcher, scanStates, uploadedPaths } = createHarness(relative => okUpload(`v-${ relative }`));

      await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);

      expect(uploadedPaths).toEqual(['ok.txt']);
      expect(scanStates[scanStates.length - 1].state).toBe('error');
      expect(scanStates[scanStates.length - 1].lastError).toContain('Could not read directory locked (EACCES)');
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('skips stat ENOENT cleanly and isolates readFile EACCES without aborting sibling files', async() => {
    const vanished = path.join(tempRoot, 'a-vanished.txt');
    const unreadable = path.join(tempRoot, 'b-unreadable.txt');

    fs.writeFileSync(vanished, 'temp');
    fs.writeFileSync(unreadable, 'secret');
    fs.writeFileSync(path.join(tempRoot, 'c-ok.txt'), 'good');

    const realStat = fs.promises.stat.bind(fs.promises);
    const statSpy = vi.spyOn(fs.promises, 'stat').mockImplementation(async(target) => {
      if (String(target) === vanished) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return realStat(target);
    });
    const realOpen = fs.promises.open.bind(fs.promises);
    const readSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async(target: any, ...rest: any[]) => {
      if (String(target) === unreadable) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return (realOpen as any)(target, ...rest);
    }) as any);

    try {
      const { watcher, scanStates, uploadedPaths } = createHarness(relative => okUpload(`v-${ relative }`));

      await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);

      expect(uploadedPaths).toEqual(['c-ok.txt']);
      expect(scanStates[scanStates.length - 1].state).toBe('error');
      expect(scanStates[scanStates.length - 1].lastError).toContain('Could not read b-unreadable.txt (EACCES)');
    } finally {
      statSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  // Story: Recordings above 2 GB are no longer refused; only an absurd (>16 GiB) size is isolated
  // Asked: 2026-12-29 · Source: Jonathon, Product Owner chat ("remove the 72mb cap")
  // Catches: the old 2 GB tracked-file limit coming back and stranding long recordings
  it('isolates files over the 16 GiB stream limit without aborting sibling files', async() => {
    const huge = path.join(tempRoot, 'a-huge.bin');

    fs.writeFileSync(huge, 'tiny-placeholder');
    fs.writeFileSync(path.join(tempRoot, 'b-ok.txt'), 'small');

    const realStat = fs.promises.stat.bind(fs.promises);
    const statSpy = vi.spyOn(fs.promises, 'stat').mockImplementation(async(target) => {
      const st = await realStat(target);

      if (String(target) === huge) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: 16 * 1024 * 1024 * 1024 + 1 });
      }
      return st;
    });

    try {
      const { watcher, scanStates, uploadedPaths } = createHarness(relative => okUpload(`v-${ relative }`));

      await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);

      expect(uploadedPaths).toEqual(['b-ok.txt']);
      expect(scanStates[scanStates.length - 1].state).toBe('error');
      expect(scanStates[scanStates.length - 1].lastError).toContain('exceeds the configured 16 GiB stream limit');
    } finally {
      statSpy.mockRestore();
    }
  });

  // Story: A recording that changes right after Files accepted it keeps its saved version and is rescanned, not reported as lost
  // Asked: 2026-12-29 · Source: Jonathon via Product Owner (tracked Recordings folder must not lose or duplicate uploads)
  // Catches: dropping the accepted version id when the file changed post-commit (next scan then conflicts on a stale base)
  it('keeps the accepted version id and queues a rescan when the file changes after upload commits', async() => {
    const target = path.join(tempRoot, 'a.txt');

    fs.writeFileSync(target, 'alpha');
    const { watcher, scanStates } = createHarness((relative) => {
      fs.appendFileSync(target, ' grew after commit');
      return okUpload(`v-${ relative }`);
    });

    await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);

    const persisted = settingsStore.get('sullaFilesRootFingerprints') as Record<string, string>;

    expect(persisted['root-1:a.txt']).toMatch(/:v-a\.txt$/);
    // #4797: a changed file is retried on a backoff timer, never an immediate rescan loop.
    expect((watcher as any).queuedRescans.has('root-1')).toBe(false);
    expect((watcher as any).changedFileRescanSkippedRoots.has('root-1')).toBe(true);
    expect(scanStates[scanStates.length - 1].lastError).toContain('changed after Files accepted the upload');
  });

  // Story: A recording still being written must not make Files rescan the folder in a tight loop
  // Asked: 2026-12-29 · Source: Jonathon via Product Owner (tracked Recordings folder; Opus review must-fix: rescan loop with no backoff)
  // Catches: the changed-file rescan delay not doubling from 5 s up to the 5 min cap, or surviving forgetRoot/shutdown
  it('backs off changed-file rescans 5s, 10s, 20s ... capped at 5 minutes, and stops on forgetRoot', async() => {
    vi.useFakeTimers();
    try {
      const { watcher } = createHarness(() => okUpload('v'));
      const scan = vi.spyOn(watcher as any, 'scanBrokeredRoot').mockResolvedValue(undefined);
      const schedule = () => (watcher as any).scheduleChangedFileRescan('root-1', tempRoot);
      const delays = () => (watcher as any).changedFileRescanDelays.get('root-1');

      schedule();
      expect(delays()).toBe(5_000);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(scan).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(scan).toHaveBeenCalledTimes(1);

      schedule();
      expect(delays()).toBe(10_000);
      schedule();
      expect(delays()).toBe(20_000);
      for (let i = 0; i < 10; i++) schedule();
      expect(delays()).toBe(300_000);

      await watcher.forgetRoot('root-1');
      scan.mockClear();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(scan).not.toHaveBeenCalled();
      schedule();
      expect((watcher as any).changedFileRescanTimers.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // Story: Same as above, on app shutdown
  // Asked: 2026-12-29 · Source: Opus review must-fix (rescan backoff)
  // Catches: a pending retry timer firing a scan after shutdown
  it('shutdown cancels pending changed-file rescans', async() => {
    vi.useFakeTimers();
    try {
      const { watcher } = createHarness(() => okUpload('v'));
      const scan = vi.spyOn(watcher as any, 'scanBrokeredRoot').mockResolvedValue(undefined);

      (watcher as any).scheduleChangedFileRescan('root-1', tempRoot);
      watcher.shutdown();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(scan).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates version-mismatch conflicts without aborting sibling files', async() => {
    fs.writeFileSync(path.join(tempRoot, 'a-conflict.txt'), 'local');
    fs.writeFileSync(path.join(tempRoot, 'b-ok.txt'), 'ok');

    const refreshFinderBadges = vi.fn().mockResolvedValue(undefined);
    const scanStates:RecordedScanState[] = [];
    const uploadedPaths:string[] = [];
    const requestFiles = vi.fn(async(endpoint:string) => {
      if (endpoint.startsWith('/v1/files?')) {
        return new Response(JSON.stringify([{ path: 'a-conflict.txt', size: 5, current_version_id: 'remote-v99' }]), {
          status:  200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const relative = new URL(endpoint, 'http://local').searchParams.get('path') ?? '';

      uploadedPaths.push(relative);
      return okUpload(`v-${ relative }`);
    });
    const rawLocalRequest = vi.fn(async(endpoint:string, init?:RequestInit) => {
      if (endpoint.endsWith('/scan-state') && typeof init?.body === 'string') {
        scanStates.push(JSON.parse(init.body) as RecordedScanState);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const watcher = new SullaFilesWatcherTrackedRoots({
      filesRequests: { rawLocalRequest } as any,
      rootStatuses:  vi.fn().mockResolvedValue([{
        id: 'root-1', name: 'Root 1', collectionId: 'col-1', paused: false, exclusions: [],
      }]),
      requestFiles,
      refreshFinderBadges,
      clearBadge: vi.fn(),
    });

    await (watcher as any).scanBrokeredRootNow('root-1', tempRoot);

    expect(uploadedPaths).toEqual(['b-ok.txt']);
    expect(scanStates[scanStates.length - 1].state).toBe('error');
    expect(scanStates[scanStates.length - 1].lastError).toContain('no matching previously synced version');
  });
});
