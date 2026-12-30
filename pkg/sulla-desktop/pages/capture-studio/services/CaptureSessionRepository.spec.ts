// SPDX-License-Identifier: GPL-2.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CaptureSessionManifestWriter,
  CaptureSessionRecovery,
  CaptureSessionRepository,
} from './CaptureSessionRepository';

// Story: Recordings is a tracked folder; a new capture session shows up once, under one
// session name, and in-progress sessions are distinguishable.
// Asked by: Jonathon, 2026-12-29 8:05 PM, chat with the Product Owner
// ("we just need to have 'recordings' as a tracked folder").
// Protects: PR #4782 (Recordings: built-in tracked folder + staged sessions).
describe('Recordings capture sessions (S1)', () => {
  let root: string;
  const readManifest = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const visible = () => fs.readdirSync(root).filter(n => !n.startsWith('.'));

  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-s1-')) });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) });

  const repo = (ids?: string[]) => new CaptureSessionRepository(
    root, new CaptureSessionManifestWriter(), fs, path, ids ? () => ids.shift() as string : undefined,
  );

  it('keeps an in-progress session hidden under .in-progress with status "recording"', () => {
    const s = repo().begin('2026-12-29T20:00:00Z');
    expect(visible()).toEqual([]);
    expect(s.directory).toContain(`${ path.sep }.in-progress${ path.sep }`);
    expect(readManifest(s.directory).status).toBe('recording');
  });

  it('publishes a finished session under exactly one name, with no renamed duplicate', () => {
    const r = repo();
    const s = r.begin('2026-12-29T20:00:00Z');
    fs.writeFileSync(path.join(s.directory, 'screen.webm'), 'x');
    const finalDir = r.complete(s, { sessionId: 'ignored', startedAt: '2026-12-29T20:00:00Z', status: 'recording' });
    expect(visible()).toEqual([s.sessionId]);
    expect(fs.readdirSync(path.join(root, '.in-progress'))).toEqual([]);
    expect(readManifest(finalDir)).toMatchObject({ sessionId: s.sessionId, status: 'complete' });
    expect(fs.existsSync(path.join(finalDir, 'screen.webm'))).toBe(true);
    expect(visible().some(n => /^Recording \d{4}-\d{2}-\d{2} at /.test(n))).toBe(false);
  });

  it('two sessions started in the same minute get distinct directories', () => {
    const r = repo(['aaa', 'aaa', 'bbb']);
    const a = r.begin('2026-12-29T20:00:10Z');
    const b = r.begin('2026-12-29T20:00:40Z');
    expect(a.sessionId).toBe('aaa');
    expect(b.sessionId).toBe('bbb');
  });

  it('refuses to overwrite an existing published session', () => {
    const r = repo(['dup']);
    const s = r.begin('t');
    fs.mkdirSync(path.join(root, 'dup'));
    fs.writeFileSync(path.join(root, 'dup', 'keep.txt'), 'legacy');
    expect(() => r.complete(s, { sessionId: 'dup', startedAt: 't', status: 'recording' })).toThrow(/already exists/);
    expect(fs.readFileSync(path.join(root, 'dup', 'keep.txt'), 'utf8')).toBe('legacy');
  });

  it('startup recovery publishes abandoned sessions as "interrupted" and leaves legacy items untouched', () => {
    fs.mkdirSync(path.join(root, 'Recording 2026-01-01 at 10.00.00'));
    fs.writeFileSync(path.join(root, 'Recording 2026-01-01 at 10.00.00', 'a.webm'), 'legacy');
    fs.writeFileSync(path.join(root, 'Recording 2026-01-01 at 10.00.00.capture.json'), '{}');
    const s = repo().begin('2026-12-29T20:00:00Z');
    fs.writeFileSync(path.join(s.directory, 'screen.webm'), 'partial');

    expect(new CaptureSessionRecovery(root).recover()).toBe(1);
    expect(readManifest(path.join(root, s.sessionId)).status).toBe('interrupted');
    expect(fs.readFileSync(path.join(root, s.sessionId, 'screen.webm'), 'utf8')).toBe('partial');
    expect(fs.readFileSync(path.join(root, 'Recording 2026-01-01 at 10.00.00', 'a.webm'), 'utf8')).toBe('legacy');
    expect(fs.readFileSync(path.join(root, 'Recording 2026-01-01 at 10.00.00.capture.json'), 'utf8')).toBe('{}');
  });

  it('recovery keeps a corrupt manifest as evidence instead of losing the session', () => {
    const s = repo().begin('t');
    fs.writeFileSync(path.join(s.directory, 'manifest.json'), '{trunc');
    expect(new CaptureSessionRecovery(root).recover()).toBe(1);
    const dir = path.join(root, s.sessionId);
    expect(readManifest(dir).status).toBe('interrupted');
    expect(fs.existsSync(path.join(dir, 'manifest.unreadable-1.json'))).toBe(true);
  });
});
