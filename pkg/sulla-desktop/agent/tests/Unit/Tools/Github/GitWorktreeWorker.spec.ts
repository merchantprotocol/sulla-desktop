// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GitWorktreeWorker } from '../../../../tools/github/git_worktree';
import { runCommand } from '../../../../tools/util/CommandRunner';

vi.mock('../../../../tools/util/CommandRunner', () => ({ runCommand: vi.fn() }));

describe('GitWorktreeWorker', () => {
  beforeEach(() => vi.clearAllMocks());

  it('creates the default worktree as a sibling of the repository', async() => {
    // risk: data isolation — a default checkout must stay beside the caller's repo, not on a shared VM path.
    vi.mocked(runCommand)
      .mockResolvedValueOnce({ exitCode: 0, stdout: '/agents/job/repo\n', stderr: '' } as any)
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'Preparing worktree', stderr: '' } as any);

    const worker = new GitWorktreeWorker();
    const result = await (worker as any)._validatedCall({
      absolutePath: '/agents/job/repo', action: 'add', branch: 'feature/ui polish', createBranch: true,
    });

    expect(result.successBoolean).toBe(true);
    expect(vi.mocked(runCommand).mock.calls[1][0]).toContain('"/agents/job/repo-feature-ui-polish"');
  });
});
