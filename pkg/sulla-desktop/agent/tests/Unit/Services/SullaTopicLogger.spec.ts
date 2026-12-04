// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SullaTopicLogger } from '../../../../utils/sullaLog';

describe('SullaTopicLogger', () => {
  const roots: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  // risk: data integrity — the first diagnostic write must create the log directory after switching to the rotating writer.
  it('creates a missing directory before persisting the first topic entry', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-topic-logger-'));
    roots.push(root);
    const logDir = path.join(root, 'nested', 'logs');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    new SullaTopicLogger(logDir).log({ topic: 'synthetic', level: 'info', message: 'first diagnostic entry' });

    expect(fs.readFileSync(path.join(logDir, 'synthetic.log'), 'utf8')).toContain('message: first diagnostic entry');
  });
});
