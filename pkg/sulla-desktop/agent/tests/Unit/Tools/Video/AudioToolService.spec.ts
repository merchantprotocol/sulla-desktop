// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AudioToolService } from '../../../../tools/video/AudioToolService';
import { CaptureSessionRepository } from '../../../../tools/video/CaptureSessionRepository';
import { hostOutputService } from './hostMedia';
import type { ProbeService } from '../../../../tools/video/ProbeService';

const probe = { container: 'mp4', duration: 10, streams: [{ type: 'video' }, { type: 'audio' }] };
const noProbe = { inspect: async() => { throw new Error('no ffprobe in unit test'); } } as unknown as ProbeService;

let dir: string;
beforeEach(async() => { dir = await mkdtemp(path.join(tmpdir(), 'sync-')); });
afterEach(async() => { await rm(dir, { recursive: true, force: true }); });

async function makeSession(streams: object[], status = 'complete') {
  const sessionDir = path.join(dir, 'Session 🎥');
  await mkdir(sessionDir, { recursive: true });
  for (const f of ['screen.mp4', 'mic.wav']) await writeFile(path.join(sessionDir, f), 'x');
  await writeFile(path.join(sessionDir, 'manifest.json'), JSON.stringify({ sessionId: 's1', status, streams }));
  return sessionDir;
}

function service(calls: string[][]) {
  const fake: any = {
    toolchain: { requireBinary: async(n: string) => `/bin/${ n }` },
    runner: { runFfmpeg: async(_c: string, args: string[]) => { calls.push(args); return { stdout: '', stderr: '' }; } },
    files: { allocate: async() => path.join(dir, 'out.mp4'), cleanup: async() => undefined },
    validation: { media: async(p: string) => ({ path: p, probe }), duration: () => 10 },
    results: { output: async(file: string, checks: object) => ({ ok: true, outputs: [file], verification: { duration: 10, ...checks } }) },
  };
  return new AudioToolService(fake.toolchain, fake.runner, fake.files, fake.validation, undefined, fake.results, new CaptureSessionRepository(noProbe, hostOutputService()));
}

describe('AudioToolService.syncAudio', () => {
  // Story: Mic audio is lined up with the screen video using the offsets Capture Studio recorded
  // Asked: 2026-12-29 · Source: Product Owner brief S3 (sync offset from manifest startOffset)
  // Catches: wrong sign/size of the audio delay so voice and picture drift apart
  it('delays the mic by (mic startOffset - video startOffset) from the manifest', async() => {
    const sessionDir = await makeSession([{ type: 'screen', filename: 'screen.mp4', startOffset: 200 }, { type: 'mic', filename: 'mic.wav', startOffset: 1200 }]);
    const calls: string[][] = [];
    const result: any = await service(calls).syncAudio(path.join(sessionDir, 'screen.mp4'));
    expect(calls[0].join(' ')).toContain('adelay=1000:all=1');
    expect(result.verification.offsetAppliedMs).toBe(1000);
    expect(calls[0]).toContain(path.join(sessionDir, 'mic.wav'));
  });

  // Catches: a mic that started before the video being delayed instead of trimmed
  it('trims the mic start when it began before the video', async() => {
    const sessionDir = await makeSession([{ type: 'screen', filename: 'screen.mp4', startOffset: 500 }, { type: 'mic', filename: 'mic.wav', startOffset: 0 }]);
    const calls: string[][] = [];
    await service(calls).syncAudio(path.join(sessionDir, 'screen.mp4'));
    expect(calls[0].join(' ')).toContain('atrim=start=0.5');
  });

  // Story: A session with no mic gives a clear error instead of a bad render
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: no mic)
  // Catches: crash or silent output when there is nothing to sync
  it('errors clearly when the session has no mic track', async() => {
    const sessionDir = await makeSession([{ type: 'screen', filename: 'screen.mp4' }]);
    await expect(service([]).syncAudio(path.join(sessionDir, 'screen.mp4'))).rejects.toThrow(/no mic track/);
  });

  // Story: Unfinished sessions are never edited by accident
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: in-progress session)
  // Catches: syncing a manifest that still says "recording"
  it('refuses a session still recording', async() => {
    const sessionDir = await makeSession([{ type: 'screen', filename: 'screen.mp4' }, { type: 'mic', filename: 'mic.wav' }], 'recording');
    await expect(service([]).syncAudio(path.join(sessionDir, 'screen.mp4'))).rejects.toThrow(/still recording/);
  });
});
