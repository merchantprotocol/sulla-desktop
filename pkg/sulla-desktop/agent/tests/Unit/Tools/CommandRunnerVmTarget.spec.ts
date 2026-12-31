// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withAgentContainerRuntime } from '../../../services/AgentContainerRuntimeRegistry';
import { runCommand } from '../../../tools/util/CommandRunner';

const runtimeBinding = {
  podId: 'agent-pod-17', subject: 'test-agent', jobId: 'job-17', deviceId: 'device-17', workspacePath: '/work',
};

/** Real executable boundary for exercising spawn arguments without module mocks. */
class RuntimeExecutableFixture {
  readonly directory = mkdtempSync(join(tmpdir(), 'sulla-vm-exec-'));
  readonly executablePath = join(this.directory, 'sulla-runtime-fixture');
  private readonly argumentsPath = join(this.directory, 'arguments.txt');

  constructor() {
    const escapedArgumentsPath = this.argumentsPath.replace(/'/g, `'"'"'`);
    writeFileSync(this.executablePath, `#!/bin/sh
printf '%s\\n' "$@" > '${ escapedArgumentsPath }'
case "$*" in
  *'exit 23'*) printf 'permission denied' >&2; exit 23 ;;
  *'sleep forever'*) exec /bin/sleep 10 ;;
esac
printf 'runtime output'
`, { mode: 0o700 });
    chmodSync(this.executablePath, 0o700);
  }

  get arguments(): string[] {
    try { return readFileSync(this.argumentsPath, 'utf8').trimEnd().split('\n'); }
    catch { return []; }
  }

  dispose(): void { rmSync(this.directory, { recursive: true, force: true }); }
}

describe('CommandRunner explicit runtime VM target', () => {
  let runtime: RuntimeExecutableFixture;

  beforeEach(() => { runtime = new RuntimeExecutableFixture(); });
  afterEach(() => { runtime.dispose(); });

  it('keeps ordinary bound-worker exec inside that agent container', async() => {
    // risk: isolation — plain exec must not escape a worker into the shared VM.
    const result = await withAgentContainerRuntime(runtimeBinding, () => runCommand(
      'printf', ['container-target'], { runInGuest: true, runtimePath: runtime.executablePath },
    ));

    expect(result).toMatchObject({ exitCode: 0, stdout: 'runtime output' });
    // The script first puts the container's own `claude` launcher on PATH (#4839), then runs the command as given.
    expect(runtime.arguments).toEqual([
      'exec', '--', 'docker', 'exec', '-i', 'agent-pod-17', '/bin/bash', '-lc', expect.stringMatching(/; printf container-target$/),
    ]);
  });

  it('routes only an explicit VM target through the guest runtime, not Docker or the host shell', async() => {
    // risk: isolation — a VM-specific command must reach Sulla runtime without changing plain exec.
    const result = await withAgentContainerRuntime(runtimeBinding, () => runCommand(
      'printf', ['vm-target'], { target: 'vm', runtimePath: runtime.executablePath },
    ));

    expect(result).toMatchObject({ exitCode: 0, stdout: 'runtime output' });
    expect(runtime.arguments).toEqual([
      'exec', '--', 'sh', '-lc', 'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; printf vm-target',
    ]);
    expect(runtime.arguments.join(' ')).not.toContain('docker');
  });

  it('preserves the existing host target when no guest or explicit VM route is requested', async() => {
    // risk: host boundary — exechost callers must not be redirected to the VM by the new override.
    const result = await runCommand(runtime.executablePath, ['host-target']);

    expect(result).toMatchObject({ exitCode: 0, stdout: 'runtime output' });
    expect(runtime.arguments).toEqual(['host-target']);
  });

  it('returns exit codes and timeout details from the VM route', async() => {
    // risk: execution correctness — VM failures and timeouts must remain visible to the caller.
    const failed = await withAgentContainerRuntime(runtimeBinding, () => runCommand(
      'exit 23', [], { target: 'vm', runtimePath: runtime.executablePath },
    ));
    expect(failed).toMatchObject({ exitCode: 23, stderr: 'permission denied' });

    const timedOut = await withAgentContainerRuntime(runtimeBinding, () => runCommand(
      'sleep forever', [], { target: 'vm', timeoutMs: 10, runtimePath: runtime.executablePath },
    ));
    expect(timedOut.exitCode).toBe(-1);
    expect(timedOut.stderr).toContain('[timeout]');
  });
});
