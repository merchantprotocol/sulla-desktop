// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CaptureSessionRepository } from '../../../../tools/video/CaptureSessionRepository';
import { hostOutputService } from './hostMedia';
import type { ProbeService } from '../../../../tools/video/ProbeService';

// Probing needs real ffprobe; the repository only needs "probe failed" behavior here.
const noProbe = { inspect: async() => { throw new Error('probe unavailable in unit test'); } } as unknown as ProbeService;

let root: string;
beforeEach(async() => { root = await mkdtemp(path.join(tmpdir(), 'recordings-')); });
afterEach(async() => { await rm(root, { recursive: true, force: true }); });

async function session(dir: string, manifest: object | null, files: string[]) {
  await mkdir(dir, { recursive: true });
  for (const f of files) await writeFile(path.join(dir, f), 'x');
  if (manifest) await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

describe('CaptureSessionRepository.list', () => {
  // Story: Agents see every capture session once, newest first, with in-progress/interrupted/deleted sessions distinguishable
  // Asked: 2026-12-29 · Source: Product Owner chat ("recordings as a tracked folder") + brief S1/S4
  // Catches: staged sessions shown as complete, truncated sessions hidden, wrong ordering, deleted tracks unnoticed
  it('lists sessions newest first with correct status per state', async() => {
    await session(path.join(root, 'Done 🎥 one'), { sessionId: 'done', name: 'Done 🎥 one', status: 'complete', startedAt: '2026-12-29T10:00:00Z', streams: [{ type: 'screen', filename: 'screen.mp4' }, { type: 'mic', filename: 'mic.wav', startOffset: 120 }] }, ['screen.mp4', 'mic.wav']);
    await session(path.join(root, '.in-progress', 'live'), { sessionId: 'live', status: 'recording', startedAt: '2026-12-29T12:00:00Z', streams: [{ type: 'screen', filename: 'screen.mp4' }] }, ['screen.mp4']);
    await session(path.join(root, 'broken'), { sessionId: 'broken', status: 'interrupted', startedAt: '2026-12-29T11:00:00Z', streams: [{ type: 'screen', filename: 'screen.mp4' }] }, ['screen.mp4']);
    await session(path.join(root, 'gone'), { sessionId: 'gone', status: 'complete', startedAt: '2026-12-29T09:00:00Z', streams: [{ type: 'screen', filename: 'screen.mp4' }] }, []);
    await session(path.join(root, 'nomanifest'), null, ['screen.mp4']);
    await utimes(path.join(root, 'nomanifest'), new Date('2026-12-28T00:00:00Z'), new Date('2026-12-28T00:00:00Z'));

    const items = await new CaptureSessionRepository(noProbe, hostOutputService()).list(root);
    expect(items.map(i => [i.sessionId, i.status])).toEqual([
      ['live', 'in_progress'],
      ['broken', 'interrupted'],
      ['done', 'complete'],
      ['gone', 'deleted-missing-tracks'],
      ['nomanifest', 'interrupted'],
    ]);
  });

  // Story: Mic-less (and mic-only) sessions list without error and show which tracks exist
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: no mic, mic-only)
  // Catches: listing crashing or inventing a mic track
  it('reports exactly the declared tracks for no-mic and mic-only sessions', async() => {
    await session(path.join(root, 'nomic'), { sessionId: 'nomic', status: 'complete', startedAt: '2026-12-29T10:00:00Z', streams: [{ type: 'screen', filename: 'screen.mp4' }] }, ['screen.mp4']);
    await session(path.join(root, 'miconly'), { sessionId: 'miconly', status: 'complete', startedAt: '2026-12-29T11:00:00Z', streams: [{ type: 'mic', filename: 'mic.wav' }] }, ['mic.wav']);
    const items = await new CaptureSessionRepository(noProbe, hostOutputService()).list(root);
    const types = Object.fromEntries(items.map(i => [i.sessionId, (i.streams as any[]).map(s => s.type)]));
    expect(types).toEqual({ nomic: ['screen'], miconly: ['mic'] });
  });

  // Story: Two sessions started in the same minute stay separate; old flat "Recording ..." imports remain listed, not duplicated
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: two sessions same minute; legacy items untouched)
  // Catches: sessions collapsing by name/minute, legacy items vanishing or showing once per track file
  it('keeps same-minute sessions apart and lists legacy flat recordings once', async() => {
    await session(path.join(root, 'a'), { sessionId: 'a', name: 'Recording 10.00', status: 'complete', startedAt: '2026-12-29T10:00:05Z', streams: [] }, []);
    await session(path.join(root, 'b'), { sessionId: 'b', name: 'Recording 10.00', status: 'complete', startedAt: '2026-12-29T10:00:40Z', streams: [] }, []);
    await writeFile(path.join(root, 'Recording 2026-01-02 at 09.00.00.mp4'), 'x');
    await writeFile(path.join(root, 'Recording 2026-01-02 at 09.00.00-mic.wav'), 'x');
    const items = await new CaptureSessionRepository(noProbe, hostOutputService()).list(root);
    expect(items.map(i => i.sessionId ?? i.name)).toEqual(['b', 'a', 'Recording 2026-01-02 at 09.00.00']);
    expect((items[2].streams as any[]).map(s => s.type).sort()).toEqual(['mic', 'screen']);
    expect(await new CaptureSessionRepository(noProbe, hostOutputService()).list(root, 100, false)).toHaveLength(2);
  });

  // Story: Listing a missing Recordings folder is an empty list, not a crash
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: deleted session)
  // Catches: ENOENT bubbling up to the agent
  it('returns an empty list for a missing folder', async() => {
    await expect(new CaptureSessionRepository(noProbe, hostOutputService()).list(path.join(root, 'nope'))).resolves.toEqual([]);
  });
});
