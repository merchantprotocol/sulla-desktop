// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import {
  AgentPersistenceKey,
  AgentWorkspaceGitStateRecorder,
  PERSISTENCE_HASH_LABEL,
  PERSISTENCE_KIND_LABEL,
  WORKSPACE_GIT_STATE_RECEIPT_VERSION,
  type AgentWorkspaceGitStateReceipt,
} from '@pkg/agent/services/AgentWorkspaceGitStateRecorder';
import {
  GuestAtomicFileWriter,
  GuestDockerContainerExec,
} from '@pkg/agent/services/AgentWorkspaceGitStateGuestPorts';

const CHECKED_AT = Date.parse('2026-12-10T18:00:00.000Z');
const TARGET = {
  containerName: 'sulla-agent-job-1-0',
  persistenceDir: '/mnt/data/sulla/runtime/conversations/0123456789abcdef0123456789abcdef',
  workspaceRoots: ['/workspace'],
  jobId: 'job-1',
  taskIndex: 0,
  persistenceKind: 'delegated' as const,
};

function logger() {
  return { info: vi.fn(), warn: vi.fn() };
}

describe('AgentWorkspaceGitStateRecorder', () => {
  // Story: Jonathon can recover or investigate unpushed agent work before its workspace is removed so that code is never silently lost
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, “Added 2026-12-10” break-it case
  // Catches: dirty or unpushed work being omitted from the durable cleanup receipt or removal warning
  it('records and warns about dirty and unpushed work before cleanup', async() => {
    const writes: Array<{ path: string; content: string }> = [];
    const log = logger();
    const recorder = new AgentWorkspaceGitStateRecorder(
      { exec: vi.fn(async() => [
        'R\t/workspace/repo\tfeature/work\tabc123\torigin/feature/work\t2\t3',
        'R\t/workspace/clean\tmain\tdef456\torigin/main\t0\t0',
        'D',
      ].join('\n')) },
      { replace: vi.fn(async(path, content) => { writes.push({ path, content }); }) },
      { now: () => CHECKED_AT },
      log,
    );

    const summary = await recorder.record(TARGET);

    expect(summary).toEqual({
      receiptPath: `${ TARGET.persistenceDir }/.workspace-git-state.json`,
      written: true,
      repos: 2,
      dirtyFiles: 2,
      unpushedCommits: 3,
      error: null,
    });
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0].content) as AgentWorkspaceGitStateReceipt).toEqual({
      version: WORKSPACE_GIT_STATE_RECEIPT_VERSION,
      checkedAt: CHECKED_AT,
      containerName: TARGET.containerName,
      jobId: TARGET.jobId,
      taskIndex: TARGET.taskIndex,
      persistenceKind: TARGET.persistenceKind,
      repos: [
        { path: '/workspace/repo', branch: 'feature/work', head: 'abc123', dirtyFiles: 2, unpushedCommits: 3, upstream: 'origin/feature/work' },
        { path: '/workspace/clean', branch: 'main', head: 'def456', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/main' },
      ],
      error: null,
    });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('/workspace/repo branch=feature/work dirty=2 unpushed=3'));
  });

  // Story: Jonathon can tell when the unpushed-work safety check was unavailable so that a workspace is never treated as silently clean
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, “Added 2026-12-10” break-it case
  // Catches: a failed git probe preventing cleanup or producing a receipt that falsely reports a clean workspace
  it('writes an unknown-state receipt without throwing when the git probe fails', async() => {
    let receipt: AgentWorkspaceGitStateReceipt | undefined;
    const log = logger();
    const recorder = new AgentWorkspaceGitStateRecorder(
      { exec: vi.fn(async() => { throw new Error('container disappeared during restart'); }) },
      { replace: vi.fn(async(_path, content) => { receipt = JSON.parse(content) as AgentWorkspaceGitStateReceipt; }) },
      { now: () => CHECKED_AT },
      log,
    );

    await expect(recorder.record(TARGET)).resolves.toMatchObject({ written: true, repos: 0, error: 'container disappeared during restart' });
    expect(receipt).toMatchObject({ repos: [], error: 'container disappeared during restart' });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('git state unknown: container disappeared during restart'));
  });

  // Story: A finished agent container that never cloned a repository is proven clean, so its dead container can be removed (B2)
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S5
  // Catches: "no repositories found" being recorded as an unknown state, which keeps every repo-less dead container forever
  it.each([
    { name: 'a complete scan with no repositories is clean', stdout: 'D\n', error: null },
    { name: 'a scan that was cut off (no final D line) stays unknown', stdout: '', error: 'git repository scan did not finish' },
    { name: 'a root whose scan failed stays unknown even with D', stdout: 'E\t/home/agent\nD\n', error: 'git repository scan failed under: /home/agent' },
    { name: 'a repo whose counts failed stays unknown', stdout: 'R\t/workspace/repo\tmain\tabc\t\t-1\t0\nD\n', error: 'git counts unavailable for: /workspace/repo' },
    { name: 'a repo without HEAD stays unknown', stdout: 'R\t/workspace/repo\tmain\t\torigin/main\t0\t0\nD\n', error: 'git HEAD unavailable for: /workspace/repo' },
  ])('$name', async({ stdout, error }) => {
    let receipt: AgentWorkspaceGitStateReceipt | undefined;
    const recorder = new AgentWorkspaceGitStateRecorder(
      { exec: vi.fn(async() => stdout) },
      { replace: vi.fn(async(_path, content) => { receipt = JSON.parse(content) as AgentWorkspaceGitStateReceipt; }) },
      { now: () => CHECKED_AT },
      logger(),
    );

    await recorder.record(TARGET);

    expect(receipt?.error ?? null).toBe(error);
  });
});

describe('workspace identity and guest write guards', () => {
  // Story: Chat-owned workspaces remain resumable while delegated agent workspaces may be swept after retention
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, “Added 2026-12-10”
  // Catches: a conversation persistence key being labelled as delegated and becoming eligible for deletion
  it('labels conversation persistence separately from delegated work', () => {
    expect(AgentPersistenceKey.from('conversation:sulla-desktop:thread-1')?.labels()).toEqual({
      [PERSISTENCE_HASH_LABEL]: expect.stringMatching(/^[a-f0-9]{32}$/),
      [PERSISTENCE_KIND_LABEL]: 'conversation',
    });
    expect(AgentPersistenceKey.from('agent-job-1-0')?.labels()).toMatchObject({ [PERSISTENCE_KIND_LABEL]: 'delegated' });
  });

  // Story: Workspace cleanup cannot be redirected outside the conversations root so that unrelated VM data is never overwritten or removed
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L1 deletion safety
  // Catches: traversal or an invalid container name reaching the privileged guest command boundary
  it('rejects unsafe guest targets before invoking the VM command boundary', async() => {
    const guestCommand = vi.fn(async() => '');
    const writer = new GuestAtomicFileWriter(guestCommand, '/mnt/data/sulla/runtime/conversations');
    const exec = new GuestDockerContainerExec(guestCommand);

    await expect(writer.replace('/mnt/data/sulla/runtime/conversations/hash/../../postgres/data', 'x')).rejects.toThrow('Refusing guest write outside');
    await expect(exec.exec('agent;rm-rf', ['true'], 1_000)).rejects.toThrow('invalid container name');
    expect(guestCommand).not.toHaveBeenCalled();
  });
});

describe('Git-state receipt never carries a remote credential', () => {
  it('records the repo state without any remote URL or embedded token (real git probe)', async() => {
    // risk: security — the receipt sits on the VM disk; a token in a remote URL must never land in it.
    // With no save step there is no remote to record: the receipt holds branch/head/counts only.
    const { spawnSync } = await import('node:child_process');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const os = await import('node:os');
    const nodePath = await import('node:path');
    const root = mkdtempSync(nodePath.join(os.tmpdir(), 'sulla-git-state-'));
    const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.stderr);
    };
    try {
      const workspace = nodePath.join(root, 'workspace');
      git('init', '--quiet', '--initial-branch=main', nodePath.join(workspace, 'repo'));
      git('-C', nodePath.join(workspace, 'repo'), 'remote', 'add', 'origin', 'https://x-access-token:ghp_SECRETSECRET@github.com/acme/widget.git');
      const writes: string[] = [];
      const recorder = new AgentWorkspaceGitStateRecorder(
        { exec: async(_name, args) => {
          const result = spawnSync(args[0], args.slice(1), { env, encoding: 'utf8' });
          return result.stdout;
        } },
        { replace: async(_path, content) => { writes.push(content) } },
        { now: () => CHECKED_AT },
        logger(),
        undefined,
        20_000,
      );

      await recorder.record({ ...TARGET, workspaceRoots: [workspace] });

      const receipt = JSON.parse(writes[0]) as AgentWorkspaceGitStateReceipt;
      const repo = receipt.repos.find(candidate => candidate.path === nodePath.join(workspace, 'repo'));
      expect(repo).toMatchObject({ branch: 'main', dirtyFiles: 0, unpushedCommits: 0, upstream: null });
      expect(repo).not.toHaveProperty('remoteUrl');
      expect(writes[0]).not.toContain('github.com');
      expect(writes[0]).not.toContain('ghp_SECRETSECRET');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Git-state receipt scans every requested root', () => {
  // Story: Cleanup never deletes a stopped agent container with unpushed git work (F1)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F1)
  // Catches: a requested scan root that does not exist being recorded as "0 repositories clean" (the data-loss bug)
  it('records an error receipt, not a clean one, when a requested root is missing (real shell)', async() => {
    const { spawnSync } = await import('node:child_process');
    const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs');
    const os = await import('node:os');
    const nodePath = await import('node:path');
    const root = mkdtempSync(nodePath.join(os.tmpdir(), 'sulla-git-roots-'));
    try {
      const present = nodePath.join(root, 'present');
      mkdirSync(present);
      const writes: string[] = [];
      const recorder = new AgentWorkspaceGitStateRecorder(
        { exec: async(_name, args) => spawnSync(args[0], args.slice(1), { env: { ...process.env, HOME: root }, encoding: 'utf8' }).stdout },
        { replace: async(_path, content) => { writes.push(content) } },
        { now: () => CHECKED_AT },
        logger(),
        undefined,
        20_000,
      );

      await recorder.record({ ...TARGET, workspaceRoots: [present, nodePath.join(root, 'missing')] });

      const receipt = JSON.parse(writes[0]) as AgentWorkspaceGitStateReceipt;
      expect(receipt.version).toBe(WORKSPACE_GIT_STATE_RECEIPT_VERSION);
      expect(receipt.error).toEqual(expect.any(String));
      expect(receipt.error).toContain('missing');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Story: Cleanup never deletes a stopped agent container with unpushed git work (F1)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F1)
  // Catches: the wrapper dropping a root so a checkout is never scanned
  it('passes seconds, the script and every root to the container shell in that order', async() => {
    const exec = vi.fn(async() => 'D\n');
    const recorder = new AgentWorkspaceGitStateRecorder(
      { exec },
      { replace: vi.fn(async() => {}) },
      { now: () => CHECKED_AT },
      logger(),
    );

    await recorder.record({ ...TARGET, workspaceRoots: ['/workspace/sulla-agents/h', '/workspace'] });

    const args = (exec.mock.calls[0] as unknown as [string, string[]])[1];
    expect(args.slice(0, 2)).toEqual(['sh', '-c']);
    expect(args.slice(-2)).toEqual(['/workspace/sulla-agents/h', '/workspace']);
  });

  // Story: Cleanup never deletes a stopped agent container with unpushed git work (F2/M3)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F2)
  // Catches: a commit on a local branch that was never pushed being invisible once HEAD is back on a branch equal to its upstream
  it('counts an unpushed commit on another local branch after checking out the pushed branch (real git)', async() => {
    const { spawnSync } = await import('node:child_process');
    const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs');
    const os = await import('node:os');
    const nodePath = await import('node:path');
    const root = mkdtempSync(nodePath.join(os.tmpdir(), 'sulla-git-branches-'));
    const env = {
      ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    };
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.stderr);
    };
    try {
      const remote = nodePath.join(root, 'remote.git');
      const workspace = nodePath.join(root, 'workspace');
      const repo = nodePath.join(workspace, 'repo');
      mkdirSync(workspace);
      git(root, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
      git(root, 'clone', '--quiet', remote, repo);
      git(repo, 'checkout', '--quiet', '-B', 'main');
      git(repo, 'commit', '--quiet', '--allow-empty', '-m', 'base');
      git(repo, 'push', '--quiet', '-u', 'origin', 'main');
      git(repo, 'checkout', '--quiet', '-b', 'feature');
      git(repo, 'commit', '--quiet', '--allow-empty', '-m', 'never pushed');
      git(repo, 'checkout', '--quiet', 'main');

      const writes: string[] = [];
      const recorder = new AgentWorkspaceGitStateRecorder(
        { exec: async(_name, args) => spawnSync(args[0], args.slice(1), { env, encoding: 'utf8' }).stdout },
        { replace: async(_path, content) => { writes.push(content) } },
        { now: () => CHECKED_AT },
        logger(),
        undefined,
        20_000,
      );

      await recorder.record({ ...TARGET, workspaceRoots: [workspace] });

      const receipt = JSON.parse(writes[0]) as AgentWorkspaceGitStateReceipt;
      const entry = receipt.repos.find(candidate => candidate.path === repo);
      expect(entry?.branch).toBe('main');
      expect(entry?.unpushedCommits).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
