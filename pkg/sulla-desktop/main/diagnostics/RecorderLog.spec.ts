// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RecorderLog } from './RecorderLog';
import { FileWriteMonitor } from './FileWriteMonitor';

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
function tempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-recorder-test-'));
  temporaryDirectories.push(directory);
  return directory;
}

describe('resource recorder diagnostics', () => {
  // Story: Jonathon can diagnose wake pressure without the recorder log consuming more than five megabytes
  // Asked: 2026-12-10 · Source: ACCEPTANCE-wake-load.md W5 and epic brief S5
  // Catches: rotation retaining too many files or allowing retained recorder data to exceed the storage cap
  it('rotates into at most two files whose combined size stays below five megabytes', () => {
    const directory = tempDirectory();
    const recorder = new RecorderLog(directory, () => 1_000);
    const payload = 'x'.repeat(1_200_000);
    for (let index = 0; index < 6; index++) recorder.write({ index, payload });
    recorder.close();

    const files = fs.readdirSync(path.join(directory, 'recorder'));
    const bytes = files.reduce((total, file) => total + fs.statSync(path.join(directory, 'recorder', file)).size, 0);
    expect(files.sort()).toEqual(['resource-recorder.1.ndjson', 'resource-recorder.ndjson']);
    expect(bytes).toBeLessThan(5_000_000);
  });

  // Story: Jonathon can identify a file responsible for more than fifty megabytes of writes in sixty seconds
  // Asked: 2026-12-10 · Source: ACCEPTANCE-wake-load.md W5 and epic brief S5
  // Catches: a large write being omitted or reported without its path and byte total
  it('records the path and bytes when writes cross fifty megabytes in one minute', () => {
    const directory = tempDirectory();
    const target = path.join(directory, 'synthetic-large-write.bin');
    const events: Array<Record<string, unknown>> = [];
    const monitor = new FileWriteMonitor(event => events.push(event), () => 10_000);
    monitor.install();
    try {
      fs.writeFileSync(target, Buffer.alloc(51 * 1024 * 1024));
    } finally {
      monitor.uninstall();
    }

    expect(events).toContainEqual(expect.objectContaining({
      event: 'large_file_write',
      path: path.resolve(target),
      bytes: 51 * 1024 * 1024,
    }));
  });
});
