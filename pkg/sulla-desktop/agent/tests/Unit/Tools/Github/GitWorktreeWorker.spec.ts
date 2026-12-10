// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitWorktreeWorker } from '../../../../tools/github/git_worktree';
import { githubToolManifests } from '../../../../tools/github/manifests';
import { toolDecisionPort } from '../../../../tools/toolDecisionPort';
import { runCommand } from '../../../../tools/util/CommandRunner';

vi.mock('../../../../tools/util/CommandRunner', () => ({ runCommand: vi.fn() }));

describe('GitWorktreeWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // These tests exercise Git behavior, not the external human approval inbox.
    vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  const createWorker = (loadCheckoutExplainer: () => Promise<{ explainIfMissing: (absolutePath: string, genericExplanation?: boolean) => Promise<string | undefined> }>) => {
    const manifest = githubToolManifests.find(tool => tool.name === 'git_worktree')!;
    const worker = new GitWorktreeWorker(loadCheckoutExplainer);
    worker.name = manifest.name;
    worker.description = manifest.description;
    worker.schemaDef = manifest.schemaDef;
    worker.metadata.category = manifest.category;
    return worker;
  };

  it('creates the default worktree beside the repo without probing the checkout first', async() => {
    // risk: workspace isolation — successful Git calls must not incur a VM probe for a container-local path.
    vi.mocked(runCommand)
      .mockResolvedValueOnce({ exitCode: 0, stdout: '/agents/job/repo\n', stderr: '' } as any)
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'Preparing worktree', stderr: '' } as any);
    const loadCheckoutExplainer = vi.fn(async() => ({ explainIfMissing: vi.fn(async() => undefined) }));

    const worker = createWorker(loadCheckoutExplainer);
    const result = await worker.call({
      absolutePath: '/agents/job/repo', action: 'add', branch: 'feature/ui polish', createBranch: true,
    });

    expect(result.success).toBe(true);
    expect(vi.mocked(runCommand)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runCommand).mock.calls[1][0]).toContain('"/agents/job/repo-feature-ui-polish"');
    expect(loadCheckoutExplainer).not.toHaveBeenCalled();
  });

  it('explains a vanished checkout only after Git reports a missing repository', async() => {
    vi.mocked(runCommand).mockResolvedValueOnce({
      exitCode: 128,
      stdout:   '',
      stderr:   'fatal: not a git repository (or any of the parent directories): .git',
    } as any);
    const explainer = { explainIfMissing: vi.fn(async() => 'The worker checkout is gone; use its GitHub branch.') };
    const loadCheckoutExplainer = vi.fn(async() => explainer);
    const worker = createWorker(loadCheckoutExplainer);

    const result = await worker.call({ absolutePath: '/agents/job/repo', action: 'list' });

    expect(result.success).toBe(false);
    expect(result.error).toBe('The worker checkout is gone; use its GitHub branch.');
    expect(loadCheckoutExplainer).toHaveBeenCalledOnce();
    expect(explainer.explainIfMissing).toHaveBeenCalledWith('/agents/job/repo', true);
  });

  it('preserves ordinary Git errors without loading checkout guidance', async() => {
    vi.mocked(runCommand).mockResolvedValueOnce({ exitCode: 128, stdout: '', stderr: 'fatal: remote origin does not exist' } as any);
    const loadCheckoutExplainer = vi.fn(async() => ({ explainIfMissing: vi.fn(async() => 'not used') }));
    const worker = createWorker(loadCheckoutExplainer);

    const result = await worker.call({ absolutePath: '/agents/job/repo', action: 'list' });

    expect(result.success).toBe(false);
    expect(result.result).toContain('fatal: remote origin does not exist');
    expect(loadCheckoutExplainer).not.toHaveBeenCalled();
  });
});
