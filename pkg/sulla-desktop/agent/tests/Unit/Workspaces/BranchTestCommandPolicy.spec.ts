// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { BranchTestCommandPolicy } from '@pkg/agent/services/workspaces/BranchTestCommandPolicy';
import { BranchTestCommandRefusedError } from '@pkg/agent/services/workspaces/SharedWorkspaceErrors';

const policy = new BranchTestCommandPolicy();

describe('BranchTestCommandPolicy.assertReadOnly', () => {
  // Story: shared package store stays correct: a branch test run never installs packages into the shared node_modules
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: a test command changing packages every agent shares, or hidden behind && / env prefixes
  it.each([
    'npm install',
    'npm ci && npm test',
    'yarn',
    'pnpm add left-pad',
    'FOO=1 npx vitest run; yarn install',
    'env CI=1 pnpm install --frozen-lockfile',
    'corepack enable',
    'pip install requests',
  ])('refuses %s', (command) => {
    expect(() => policy.assertReadOnly(command)).toThrow(BranchTestCommandRefusedError);
  });

  // Story: no lost work: a branch test run never rewrites the writer's snapshot files
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: vitest -u changing the writer's tree while "just testing"
  it.each([
    'npx vitest run -u',
    'npx vitest run --update',
    'jest --updateSnapshot',
    'npm test -- --update-snapshots',
  ])('refuses snapshot update %s', (command) => {
    expect(() => policy.assertReadOnly(command)).toThrow(BranchTestCommandRefusedError);
  });

  it.each([
    'npx vitest run path/to.spec.ts',
    'npm test',
    'yarn test --reporter=dot',
    'pnpm run lint && go test ./...',
  ])('allows %s', (command) => {
    expect(() => policy.assertReadOnly(command)).not.toThrow();
  });
});
