// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hostOutputService } from './hostMedia';

let dir: string;
beforeEach(async() => { dir = await mkdtemp(path.join(tmpdir(), 'media-out-')); });
afterEach(async() => { await rm(dir, { recursive: true, force: true }); });

describe('MediaOutputService', () => {
  // Story: Agents never edit a recording that is still being captured
  // Asked: 2026-12-29 · Source: Product Owner chat (in-progress sessions distinguishable) + break-it cases
  // Catches: editing a half-written file under .in-progress or a manifest with status "recording"
  it('refuses in-progress sessions always (no override)', async() => {
    const staged = path.join(dir, '.in-progress', 'S1');
    await mkdir(staged, { recursive: true });
    await writeFile(path.join(staged, 'screen.mp4'), 'x');
    const flat = path.join(dir, 'S2');
    await mkdir(flat);
    await writeFile(path.join(flat, 'screen.mp4'), 'x');
    await writeFile(path.join(flat, 'manifest.json'), JSON.stringify({ status: 'recording' }));
    const svc = hostOutputService(dir);
    await expect(svc.validateInput(path.join(staged, 'screen.mp4'))).rejects.toThrow(/still recording/);
    await expect(svc.validateInput(path.join(flat, 'screen.mp4'))).rejects.toThrow(/still recording/);
  });

  // Story: A finished recording with spaces/emoji in its name can be opened; a missing one errors clearly
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: spaces/emoji names, deleted session)
  // Catches: path handling that breaks on odd names or hides a deleted file
  it('accepts spaces/emoji names and rejects missing files', async() => {
    const odd = path.join(dir, 'Recording 2026-12-29 🎥 mic.wav');
    await writeFile(odd, 'x');
    const svc = hostOutputService(dir);
    await expect(svc.validateInput(odd)).resolves.toBe(odd);
    await expect(svc.validateInput(path.join(dir, 'gone.mp4'))).rejects.toThrow(/missing or unreadable/);
  });

  // Story: Edits never overwrite the original recording or an earlier result
  // Asked: 2026-12-29 · Source: Product Owner brief (overwrite guards)
  // Catches: output path equal to an input or an existing file silently clobbered
  it('refuses to overwrite inputs or existing outputs', async() => {
    const input = path.join(dir, 'in.mp4');
    const existing = path.join(dir, 'out.mp4');
    await writeFile(input, 'x');
    await writeFile(existing, 'x');
    const svc = hostOutputService(dir);
    await expect(svc.allocate('trim', 'mp4', input, [input])).rejects.toThrow(/must not overwrite an input/);
    await expect(svc.allocate('trim', 'mp4', existing, [input])).rejects.toThrow(/already exists/);
    const fresh = await svc.allocate('trim', 'mp4', path.join(dir, 'new dir 🎬', 'a.mp4'), [input]);
    expect(fresh).toBe(path.join(dir, 'new dir 🎬', 'a.mp4'));
  });

  // Story: A job that can't fit on disk fails up front as "disk full"
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: disk-full output)
  // Catches: starting a long encode with no room and failing late
  it('reports disk full when the reserve exceeds free space', async() => {
    const input = path.join(dir, 'in.mp4');
    await writeFile(input, 'x');
    await expect(hostOutputService(dir).allocate('trim', 'mp4', path.join(dir, 'o.mp4'), [input], 1e15)).rejects.toThrow(/disk full at/);
  });

  // Story: Transcript/caption/EDL/concat sidecars never overwrite a file the user already has
  // Asked: 2026-12-29 · Source: Coding Manager brief (#4807 sidecar overwrite guard)
  // Catches: a video tool silently clobbering (or later cleaning up) an existing .srt/.txt/.edl.json
  it('refuseExisting rejects when any sidecar exists and passes when none do', async() => {
    const svc = hostOutputService(dir);
    const txt = path.join(dir, 'a.txt');
    const srt = path.join(dir, 'a.srt');
    await expect(svc.refuseExisting([txt, srt])).resolves.toBeUndefined();
    await writeFile(srt, 'x');
    await expect(svc.refuseExisting([txt, srt])).rejects.toThrow(/output already exists/);
  });
});
