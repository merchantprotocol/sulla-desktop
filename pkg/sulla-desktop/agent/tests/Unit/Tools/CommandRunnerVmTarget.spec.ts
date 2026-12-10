// SPDX-License-Identifier: GPL-2.0-or-later
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock('child_process', () => ({ spawn: f.spawn }));

import { withAgentContainerRuntime } from '../../../services/AgentContainerRuntimeRegistry';
import { runCommand } from '../../../tools/util/CommandRunner';

const runtimeBinding = {
  podId: 'agent-pod-17', subject: 'test-agent', jobId: 'job-17', deviceId: 'device-17', workspacePath: '/work',
};

function childProcess() {
  const child = new EventEmitter() as any;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

describe('CommandRunner explicit runtime VM target', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    f.spawn.mockImplementation(() => {
      const child = childProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
  });

  it('keeps ordinary bound-worker exec inside that agent container', async() => {
    // risk: isolation — plain exec must not escape a worker into the shared VM.
    await withAgentContainerRuntime(runtimeBinding, () => runCommand('printf', ['container-target'], { runInGuest: true, runtimePath: '/test/sulla-runtime' }));

    expect(f.spawn).toHaveBeenCalledWith('/test/sulla-runtime', [
      'exec', '--', 'docker', 'exec', '-i', 'agent-pod-17', '/bin/bash', '-lc', 'printf container-target',
    ], expect.objectContaining({ shell: false }));
  });

  it('routes only an explicit VM target through the guest runtime, not Docker or the host shell', async() => {
    // risk: isolation — a VM-specific command must reach Sulla runtime without changing plain exec.
    await withAgentContainerRuntime(runtimeBinding, () => runCommand('printf', ['vm-target'], { target: 'vm', runtimePath: '/test/sulla-runtime' }));

    expect(f.spawn).toHaveBeenCalledWith('/test/sulla-runtime', [
      'exec', '--', 'sh', '-lc', 'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; printf vm-target',
    ], expect.objectContaining({ shell: false }));
    expect(f.spawn.mock.calls[0][1]).not.toContain('docker');
  });

  it('preserves the existing host target when no guest or explicit VM route is requested', async() => {
    // risk: host boundary — exechost callers must not be redirected to the VM by the new override.
    await runCommand('printf', ['host-target'], { runtimePath: '/test/sulla-runtime' });

    expect(f.spawn).toHaveBeenCalledWith('printf', ['host-target'], expect.objectContaining({ shell: false }));
  });

  it('returns command exit codes and timeout details from the VM route', async() => {
    // risk: execution correctness — VM failures and timeouts must remain visible to the caller.
    const failed = childProcess();
    f.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        failed.stderr.emit('data', Buffer.from('permission denied'));
        failed.emit('close', 23);
      });
      return failed;
    });
    await expect(withAgentContainerRuntime(runtimeBinding, () => runCommand('false', [], { target: 'vm', runtimePath: '/test/sulla-runtime' })))
      .resolves.toMatchObject({ exitCode: 23, stderr: 'permission denied' });

    const timedOut = childProcess();
    f.spawn.mockImplementationOnce(() => timedOut);
    const result = await withAgentContainerRuntime(runtimeBinding, () => runCommand('sleep', ['forever'], { target: 'vm', timeoutMs: 5, runtimePath: '/test/sulla-runtime' }));
    expect(timedOut.kill).toHaveBeenCalledOnce();
    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain('[timeout]');
  });
});
