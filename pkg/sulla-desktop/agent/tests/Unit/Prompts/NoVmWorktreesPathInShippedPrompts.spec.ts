// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { getBuiltinAgentSpecs, renderBuiltinAgent } from '@pkg/agent/builtinAgents';
import { resolveMemorySeedDir } from '@pkg/agent/utils/sullaPaths';

const VM_ONLY_PATH = '/mnt/worktrees';
const HOME = '/home/synthetic';
const GIT = { name: 'Synthetic User', email: 'synthetic@example.invalid' };

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

// Story: Agents are never told to work in /mnt/worktrees (a VM-only path) so chats stop failing with the path notice
// Asked: 2026-12-26 · Source: Epic C brief, Memory/sulla/worktrees-path-notice/PROJECT.md (C3)
// Catches: a built-in agent prompt, skill or memory-seed page that sends an agent to the VM-only worktrees path again
describe('shipped agent guidance (C3)', () => {
  it('no built-in agent definition, as seeded, mentions the VM-only worktrees path', () => {
    const specs = getBuiltinAgentSpecs();
    expect(specs.length).toBeGreaterThan(0);

    const offenders = specs
      .filter(spec => JSON.stringify(renderBuiltinAgent(spec, HOME, GIT)).includes(VM_ONLY_PATH))
      .map(spec => spec.slug);

    expect(offenders).toEqual([]);
  });

  it('no shipped memory-seed page or skill mentions the VM-only worktrees path', () => {
    const files = listFiles(resolveMemorySeedDir());
    expect(files.length).toBeGreaterThan(0);

    const offenders = files
      .filter(file => fs.readFileSync(file, 'utf8').includes(VM_ONLY_PATH))
      .map(file => path.relative(resolveMemorySeedDir(), file));

    expect(offenders).toEqual([]);
  });
});
