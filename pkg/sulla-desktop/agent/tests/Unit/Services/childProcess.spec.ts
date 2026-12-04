// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { Log } from '@pkg/utils/logging';
import { spawnFile } from '@pkg/utils/childProcess';
import { LogFileRotator } from '@pkg/utils/DiagnosticLogFileWriter';

describe('spawnFile log stdio', () => {
  const directories: string[] = [];

  afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }) });

  it('pipes child stdout and stderr through the current diagnostic writer', async() => {
    // risk: a child retains an old inode after rotation and its output disappears from active diagnostics
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-child-log-'));
    directories.push(directory);
    const log = new Log('child-output', directory);

    await spawnFile(process.execPath, ['-e', 'process.stdout.write("child stdout\\n"); process.stderr.write("child stderr\\n");'], {
      stdio: ['ignore', log, log],
    });
    await log.sync();

    const current = fs.readFileSync(log.path, 'utf8');
    expect(current).toContain('child stdout');
    expect(current).toContain('child stderr');
  });

  it('keeps an existing child pipe attached across rotation and session reopen', async() => {
    // risk: rotation/reset ends a child pipe or leaves child output attached to a stale log inode
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-child-log-'));
    directories.push(directory);
    const log = new Log('child-reopen', directory);
    const existingStream = log.stream;
    log.log('persist before rollover');
    const child = spawnFile(process.execPath, [
      '-e',
      'setTimeout(() => process.stdout.write("after rollover\\n"), 100);',
    ], { stdio: ['ignore', log, log] });

    const segment = new LogFileRotator().rotateFile(log.path);
    expect(segment).toBeDefined();
    (log as any).reopen();
    expect(log.stream).toBe(existingStream);
    await child;
    await log.sync();

    expect(fs.readFileSync(segment!, 'utf8')).toContain('persist before rollover');
    const current = fs.readFileSync(log.path, 'utf8');
    expect(current).toContain('after rollover');
  });
});
