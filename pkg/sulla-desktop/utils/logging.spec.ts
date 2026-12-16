// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

const logRoot = vi.hoisted(() => {
  const nodeFs = require('node:fs') as typeof import('node:fs');
  const nodeOs = require('node:os') as typeof import('node:os');
  const nodePath = require('node:path') as typeof import('node:path');

  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'sulla-logging-proxy-'));
});

vi.mock('@pkg/utils/paths', () => ({ default: { logs: logRoot } }));

import Logging, { Log } from '@pkg/utils/logging';

afterAll(() => fs.rmSync(logRoot, { recursive: true, force: true }));

describe('Logging default export (N3)', () => {
  it('answers interop and framework probes with undefined instead of throwing', () => {
    // risk: crash — module interop (__esModule), React ($$typeof) and Vue (__v_skip)
    // probe arbitrary props on imported objects; a throw here breaks app start.
    for (const probe of ['__esModule', '$$typeof', '__v_skip', '', 'has space', '../escape']) {
      expect(() => (Logging as Record<string, unknown>)[probe]).not.toThrow();
      expect((Logging as Record<string, unknown>)[probe]).toBeUndefined();
    }
    expect((Logging as any)[Symbol.toStringTag]).toBeUndefined();
    expect(fs.readdirSync(logRoot)).toEqual([]);
  });

  it('still creates one Log per valid topic name', () => {
    // risk: data loss — valid topics must keep logging to their own file.
    const first = Logging['proxy-spec-topic'];

    expect(first).toBeInstanceOf(Log);
    expect(Logging['proxy-spec-topic']).toBe(first);
    expect(first.path).toBe(path.join(logRoot, 'proxy-spec-topic.log'));
  });

  it('keeps rejecting invalid topics on direct construction', () => {
    // risk: path safety — a direct Log must never write outside its root.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-logging-direct-'));

    try {
      expect(() => new Log('__v_skip', directory)).toThrow('Invalid diagnostic log topic');
      expect(() => new Log('../escape', directory)).toThrow('Invalid diagnostic log topic');
      expect(fs.readdirSync(directory)).toEqual([]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
