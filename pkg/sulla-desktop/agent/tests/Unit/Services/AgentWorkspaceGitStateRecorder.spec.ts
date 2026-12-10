// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import {
  AgentPersistenceKey,
  AgentWorkspaceGitStateRecorder,
  PERSISTENCE_HASH_LABEL,
  PERSISTENCE_KIND_LABEL,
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
  workspaceRoot: '/workspace',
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
      version: 1,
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
