// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES,
  APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS,
  ApplicationDiagnosticLogFileWriter,
  DIAGNOSTIC_LOG_MAX_BYTES,
  DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY,
  DiagnosticLogFileWriter,
} from '../../../../utils/DiagnosticLogFileWriter';

describe('DiagnosticLogFileWriter', () => {
  const directories: string[] = [];

  afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }) });

  function activeFile(): { directory: string; file: string } {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-diagnostic-log-'));
    directories.push(directory);
    return { directory, file: path.join(directory, 'background.log') };
  }

  function closedSegments(directory: string): string[] {
    const root = path.join(directory, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY);
    if (!fs.existsSync(root)) return [];
    const files: string[] = [];
    const visit = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink()) visit(fullPath);
        else if (entry.isFile() && entry.name.endsWith('.log')) files.push(fullPath);
      }
    };
    visit(root);
    return files;
  }

  it('starts a new segment exactly at the hourly boundary and keeps the reader path stable', () => {
    // risk: a long-lived app log grows without bound or the active reader loses its current path
    const { directory, file } = activeFile();
    let now = 100;
    const writer = new DiagnosticLogFileWriter(file, {
      maxBytes: 128,
      rotationIntervalMs: 3_600_000,
      now: () => now,
      segmentId: () => 'segment-00000001',
    });

    writer.append('before boundary\n');
    now += 3_599_999;
    writer.append('still same segment\n');
    expect(fs.readdirSync(directory)).toEqual(['background.log']);
    now += 1;
    writer.append('after boundary\n');

    const [closed] = closedSegments(directory);
    expect(closed).toBeDefined();
    expect(fs.readFileSync(closed!, 'utf8')).toBe('before boundary\nstill same segment\n');
    expect(fs.readFileSync(file, 'utf8')).toBe('after boundary\n');
  });

  it('rotates before an append crosses the byte ceiling without deleting a closed segment', () => {
    // risk: a diagnostic stream exceeds its configured hard ceiling or rotation discards older data
    const { directory, file } = activeFile();
    const writer = new DiagnosticLogFileWriter(file, {
      maxBytes: 16,
      now: () => 1_000,
      segmentId: () => 'segment-00000002',
    });
    writer.append('1234567890\n');
    writer.append('next line\n');

    const [closed] = closedSegments(directory);
    expect(closed).toBeDefined();
    expect(fs.readFileSync(closed!, 'utf8')).toBe('1234567890\n');
    expect(fs.readFileSync(file, 'utf8')).toBe('next line\n');
    expect(fs.statSync(file).size).toBeLessThanOrEqual(16);
  });

  it('keeps historically capped application-topic writes and their closed segments at 500 KiB', () => {
    // risk: application diagnostic history grows beyond its historical per-topic bound
    const { directory, file } = activeFile();
    const writer = new ApplicationDiagnosticLogFileWriter(file, {
      now: () => 1_000,
      segmentId: () => 'segment-00000008',
    });
    writer.append(Buffer.alloc(APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES + 64, 0x78));
    writer.append('next application entry\n');

    expect(fs.statSync(file).size).toBeLessThanOrEqual(APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES);
    expect(closedSegments(directory).every(segment => fs.statSync(segment).size <= APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES)).toBe(true);
  });

  it('retains only five closed historical application segments without an engine or scheduler', () => {
    // risk: a writer-only app keeps unbounded closed history before retention-engine composition
    const { directory, file } = activeFile();
    let now = 1_000;
    let nextId = 0;
    const writer = new ApplicationDiagnosticLogFileWriter(file, {
      now: () => now,
      rotationIntervalMs: 1,
      segmentId: () => `segment-${ String(++nextId).padStart(8, '0') }`,
      pathSafety: { hasOpenDescriptor: () => false, isMountedPath: () => false },
    });

    for (let index = 0; index <= APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS + 1; index += 1) {
      if (index > 0) now += 1;
      writer.append(`entry-${ index }\n`);
    }

    const retained = closedSegments(directory);
    expect(retained).toHaveLength(APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS);
    expect(retained.map(segment => fs.readFileSync(segment, 'utf8')).sort())
      .toEqual(['entry-1\n', 'entry-2\n', 'entry-3\n', 'entry-4\n', 'entry-5\n']);
    expect(fs.readFileSync(file, 'utf8')).toBe('entry-6\n');
  });

  it('does not apply the historical byte or backup count to an unlisted application topic', () => {
    // risk: the application-only exception accidentally tightens unrelated diagnostic topics
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-diagnostic-log-'));
    directories.push(directory);
    const file = path.join(directory, 'custom-topic.log');
    let now = 1_000;
    let nextId = 0;
    const writer = new ApplicationDiagnosticLogFileWriter(file, {
      now: () => now,
      rotationIntervalMs: 1,
      segmentId: () => `segment-${ String(++nextId).padStart(8, '0') }`,
      pathSafety: { hasOpenDescriptor: () => false, isMountedPath: () => false },
    });
    writer.append(Buffer.alloc(APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES + 64, 0x78));
    for (let index = 1; index <= APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS + 1; index += 1) {
      now += 1;
      writer.append(`entry-${ index }\n`);
    }

    const retained = closedSegments(directory);
    expect(retained).toHaveLength(APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS + 1);
    expect(retained.some(segment => fs.statSync(segment).size > APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES)).toBe(true);
  });

  it('keeps overflow history when a mount-safety probe is unknown', () => {
    // risk: retention deletes a segment when the filesystem cannot prove the path is not mounted
    const { directory, file } = activeFile();
    let now = 1_000;
    let nextId = 0;
    let mountStatus: boolean | undefined = false;
    const writer = new ApplicationDiagnosticLogFileWriter(file, {
      now: () => now,
      rotationIntervalMs: 1,
      segmentId: () => `segment-${ String(++nextId).padStart(8, '0') }`,
      pathSafety: { hasOpenDescriptor: () => false, isMountedPath: () => mountStatus },
    });

    for (let index = 0; index <= APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS; index += 1) {
      if (index > 0) now += 1;
      writer.append(`entry-${ index }\n`);
    }
    mountStatus = undefined;
    now += 1;
    writer.append('overflow\n');

    expect(closedSegments(directory)).toHaveLength(APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS + 1);
    expect(fs.readFileSync(file, 'utf8')).toBe('overflow\n');
  });

  it('keeps overflow history when a segment may still have an open descriptor', () => {
    // risk: retention deletes a segment while another process may still be writing through it
    const { directory, file } = activeFile();
    let now = 1_000;
    let nextId = 0;
    let descriptorMayBeOpen = false;
    const writer = new ApplicationDiagnosticLogFileWriter(file, {
      now: () => now,
      rotationIntervalMs: 1,
      segmentId: () => 'segment-' + String(++nextId).padStart(8, '0'),
      pathSafety: { hasOpenDescriptor: () => descriptorMayBeOpen, isMountedPath: () => false },
    });

    for (let index = 0; index <= APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS; index += 1) {
      if (index > 0) now += 1;
      writer.append('entry-' + index + '\n');
    }
    descriptorMayBeOpen = true;
    now += 1;
    writer.append('overflow\n');

    expect(closedSegments(directory)).toHaveLength(APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS + 1);
    expect(fs.readFileSync(file, 'utf8')).toBe('overflow\n');
  });

  it('preserves the larger cap for non-application diagnostic writers', () => {
    // risk: restoring the app-topic cap accidentally truncates conversation diagnostics
    const { directory, file } = activeFile();
    new DiagnosticLogFileWriter(file, { now: () => 1_000 }).append(Buffer.alloc(APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES + 64, 0x78));

    expect(fs.statSync(file).size).toBeGreaterThan(APPLICATION_DIAGNOSTIC_LOG_MAX_BYTES);
    expect(fs.statSync(file).size).toBeLessThanOrEqual(DIAGNOSTIC_LOG_MAX_BYTES);
    expect(closedSegments(directory)).toHaveLength(0);
  });

  it('fails closed instead of growing an active segment when rotation cannot reserve a unique name', () => {
    // risk: a collision or filesystem race lets an active diagnostic segment exceed its hard byte ceiling
    const { directory, file } = activeFile();
    const collidedSegment = path.join(directory, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, 'background', '1970-01-01T00-00-01-000Z-segment-00000005', 'background.log');
    fs.mkdirSync(path.dirname(collidedSegment), { recursive: true });
    fs.writeFileSync(collidedSegment, 'keep existing bytes\n');
    const writer = new DiagnosticLogFileWriter(file, {
      maxBytes: 16,
      now: () => 1_000,
      segmentId: () => 'segment-00000005',
    });
    writer.append('1234567890\n');

    expect(() => writer.append('next line\n')).toThrow('Failed to rotate active diagnostic log');
    expect(fs.readFileSync(file, 'utf8')).toBe('1234567890\n');
    expect(fs.readFileSync(collidedSegment, 'utf8')).toBe('keep existing bytes\n');
    expect(fs.statSync(file).size).toBeLessThanOrEqual(16);
  });

  it('closes a prior process segment on the first append after restart', () => {
    // risk: restart compatibility fails and the next session silently overwrites or conflates old diagnostics
    const { directory, file } = activeFile();
    new DiagnosticLogFileWriter(file, { now: () => 1, segmentId: () => 'segment-00000003' }).append('first process\n');
    new DiagnosticLogFileWriter(file, { now: () => 2, segmentId: () => 'segment-00000004' }).append('after restart\n');

    const [closed] = closedSegments(directory);
    expect(closed).toBeDefined();
    expect(fs.readFileSync(closed!, 'utf8')).toBe('first process\n');
    expect(fs.readFileSync(file, 'utf8')).toBe('after restart\n');
  });

  it('fails closed on a symlinked active path', () => {
    // risk: log rotation or append follows an attacker-controlled symlink into protected data
    const { directory, file } = activeFile();
    const target = path.join(directory, 'protected.txt');
    fs.writeFileSync(target, 'protected bytes\n');
    fs.symlinkSync(target, file);

    const writer = new DiagnosticLogFileWriter(file);
    expect(() => writer.append('must not be written\n')).toThrow();
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('protected bytes\n');
  });

  it('fails closed when the closed-segment namespace is a symlink', () => {
    // risk: rotation follows an attacker-controlled segment directory and moves diagnostics into an unknown path
    const { directory, file } = activeFile();
    const segmentRoot = path.join(directory, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY);
    const protectedDirectory = path.join(directory, 'protected-segments');
    fs.mkdirSync(segmentRoot);
    fs.mkdirSync(protectedDirectory);
    fs.writeFileSync(file, 'preserve active bytes\n');
    fs.symlinkSync(protectedDirectory, path.join(segmentRoot, 'background'), 'dir');
    const writer = new DiagnosticLogFileWriter(file, { now: () => 2, segmentId: () => 'segment-00000006' });

    expect(() => writer.append('must not move the active bytes\n')).toThrow('Failed to rotate active diagnostic log');
    expect(fs.readFileSync(file, 'utf8')).toBe('preserve active bytes\n');
    expect(fs.readdirSync(protectedDirectory)).toEqual([]);
  });

  it('rejects non-log filenames before creating or modifying any path', () => {
    // risk: a logger path is accidentally widened from owned diagnostics to arbitrary files
    const { directory } = activeFile();
    const protectedFile = path.join(directory, 'settings.json');

    expect(() => new DiagnosticLogFileWriter(protectedFile)).toThrow('Invalid diagnostic log filename');
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});
