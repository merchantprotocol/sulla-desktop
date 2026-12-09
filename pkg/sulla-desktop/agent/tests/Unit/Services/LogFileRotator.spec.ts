// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { LogFileRotator } from '../../../../utils/LogFileRotator';
import {
  APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES,
  DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY,
} from '../../../../utils/DiagnosticLogFileWriter';

describe('LogFileRotator', () => {
  const directories: string[] = [];
  const now = Date.parse('2026-12-04T08:30:00.000Z');
  let nextId = 0;

  afterEach(() => {
    nextId = 0;
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  function tempDirectory(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-log-rotation-'));
    directories.push(directory);
    return directory;
  }

  function rotator(id = () => `segment-${ String(++nextId).padStart(8, '0') }`): LogFileRotator {
    return new LogFileRotator(fs, () => now, id);
  }

  it('rotates only allowlisted app diagnostics and preserves closed bytes for readers', () => {
    // risk: startup moves or deletes conversation history or an unrelated user-created .log file
    const directory = tempDirectory();
    const active = path.join(directory, 'background.log');
    const protectedConversation = path.join(directory, 'conv_thread123.log');
    const unknown = path.join(directory, 'notes.log');
    fs.writeFileSync(active, 'last useful line\n');
    fs.writeFileSync(protectedConversation, 'durable transcript\n');
    fs.writeFileSync(unknown, 'unknown file\n');

    const rotated = rotator().rotateDirectory(directory);

    expect(rotated).toHaveLength(1);
    expect(fs.readFileSync(rotated[0], 'utf8')).toBe('last useful line\n');
    expect(fs.existsSync(active)).toBe(false);
    expect(fs.readFileSync(protectedConversation, 'utf8')).toBe('durable transcript\n');
    expect(fs.readFileSync(unknown, 'utf8')).toBe('unknown file\n');
  });

  it('caps an oversized prior application log when creating its closed segment', () => {
    // risk: a pre-upgrade application log bypasses the historical 500 KiB backup ceiling after restart
    const directory = tempDirectory();
    const active = path.join(directory, 'background.log');
    fs.writeFileSync(active, Buffer.alloc(APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES + 128, 0x78));

    const [segment] = new LogFileRotator(fs, () => now, () => 'segment-00000007', APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES)
      .rotateDirectory(directory, ['background.log']);

    expect(segment).toBeDefined();
    expect(fs.statSync(segment!).size).toBeLessThanOrEqual(APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES);
    expect(fs.existsSync(active)).toBe(false);
  });

  it('does not rotate a symlink or follow it to its target', () => {
    // risk: a path swap redirects rotation into a protected file or outside the owned log root
    const directory = tempDirectory();
    const target = path.join(directory, 'protected.txt');
    const active = path.join(directory, 'background.log');
    fs.writeFileSync(target, 'do not mutate\n');
    fs.symlinkSync(target, active);

    expect(rotator().rotateFile(active)).toBeUndefined();
    expect(fs.lstatSync(active).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('do not mutate\n');
  });

  it('never overwrites a pre-existing segment when a generated name collides', () => {
    // risk: a concurrent writer or unknown file is lost during an atomic rotation
    const directory = tempDirectory();
    const active = path.join(directory, 'background.log');
    const segment = path.join(directory, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, 'background', '2026-12-04T08-30-00-000Z-segment-00000001', 'background.log');
    fs.mkdirSync(path.dirname(segment), { recursive: true });
    fs.writeFileSync(active, 'current\n');
    fs.writeFileSync(segment, 'existing segment\n');

    expect(rotator(() => 'segment-00000001').rotateFile(active)).toBeUndefined();
    expect(fs.readFileSync(active, 'utf8')).toBe('current\n');
    expect(fs.readFileSync(segment, 'utf8')).toBe('existing segment\n');
  });

  it('refuses to scan a symlinked directory', () => {
    // risk: an unknown or protected directory is treated as an owned app log root
    const directory = tempDirectory();
    const target = tempDirectory();
    fs.writeFileSync(path.join(target, 'background.log'), 'protected\n');
    const linked = path.join(directory, 'logs');
    fs.symlinkSync(target, linked, 'dir');

    expect(rotator().rotateDirectory(linked)).toEqual([]);
    expect(fs.readFileSync(path.join(target, 'background.log'), 'utf8')).toBe('protected\n');
  });
});
