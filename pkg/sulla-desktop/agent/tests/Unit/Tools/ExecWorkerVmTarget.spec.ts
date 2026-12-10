// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  runCommand: vi.fn(),
  isHostAccessEnabled: vi.fn(),
  registerSession: vi.fn(),
  revoke: vi.fn(),
  record: vi.fn(),
}));

vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand: f.runCommand }));
vi.mock('../../../tools/util/hostAccess', () => ({
  HOST_ACCESS_DISABLED_MESSAGE: 'Host access disabled',
  isHostAccessEnabled: f.isHostAccessEnabled,
}));
vi.mock('@pkg/main/MCPServerHost', () => ({
  getMCPServerHost: () => ({ running: true, registerSession: f.registerSession }),
}));

import { ExecVmAuditLogger } from '../../../tools/meta/ExecVmAuditLogger';
import { ExecWorker } from '../../../tools/meta/exec';
import { ExecHostWorker } from '../../../tools/meta/exechost';
import { metaToolManifests } from '../../../tools/meta/manifests';
import { resolveToolPlacement, requiresApproval } from '../../../tools/toolPlacement';
import { redactToolArgs } from '../../../tools/toolCardFormatters';

describe('explicit VM target on exec', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    f.runCommand.mockResolvedValue({ exitCode: 0, stdout: 'command output', stderr: '' });
    f.isHostAccessEnabled.mockResolvedValue(true);
    f.registerSession.mockReturnValue({ id: 'fixture-session', revoke: f.revoke });
  });

  it('keeps ordinary worker exec container-bound unless target vm is explicitly requested', async() => {
    // risk: isolation — default exec must stay in the worker container and VM use must be opt-in.
    const worker = new ExecWorker(() => f.runCommand as any, { record: f.record });
    worker.executionContext = { agent_id: 'signed-agent', job_id: 'signed-job' } as any;
    worker.setState({ metadata: { agentId: 'state-agent', jobId: 'state-job' } } as any);

    const ordinary = await (worker as any)._validatedCall({ command: 'pwd' });
    expect(ordinary).toMatchObject({ successBoolean: true, responseString: 'command output' });
    expect(f.runCommand).toHaveBeenLastCalledWith('pwd', [], expect.objectContaining({ runInGuest: true }));
    expect(f.runCommand.mock.calls[0][2]).not.toHaveProperty('target');
    expect(f.record).not.toHaveBeenCalled();

    const vm = await (worker as any)._validatedCall({ command: 'pwd', cwd: '/vm workspace', timeout: 60_000, stdin: 'input', target: 'vm' });
    expect(vm).toMatchObject({ successBoolean: true, responseString: 'command output' });
    expect(f.runCommand).toHaveBeenLastCalledWith("cd '/vm workspace' && pwd", [], {
      timeoutMs: 60_000, maxOutputChars: 160_000, runInGuest: true, target: 'vm', stdin: 'input',
    });
    expect(f.record).toHaveBeenCalledWith('signed-agent', 'signed-job', 'pwd');
  });

  it('preserves CLI session identity and revokes the lease after an explicit VM command', async() => {
    // risk: identity integrity — VM CLI tool calls must remain attached to the invoking agent thread.
    const worker = new ExecWorker(() => f.runCommand as any, { record: f.record });
    const state = { metadata: { threadId: 'worker-thread' } } as any;
    worker.setState(state);

    await (worker as any)._validatedCall({ command: 'sulla meta/ask_user_question {}', target: 'vm' });

    expect(f.registerSession).toHaveBeenCalledWith(state, expect.any(Number));
    expect(f.runCommand).toHaveBeenCalledWith(
      expect.stringContaining("export SULLA_TOOL_SESSION='fixture-session'; sulla meta/ask_user_question {}"),
      [], expect.objectContaining({ runInGuest: true, target: 'vm' }),
    );
    expect(f.revoke).toHaveBeenCalledOnce();
  });

  it('surfaces non-zero exit codes and timeout results without converting them to success', async() => {
    // risk: execution correctness — VM command failures and timeouts must remain visible to the caller.
    const worker = new ExecWorker(() => f.runCommand as any, { record: f.record });
    f.runCommand.mockResolvedValueOnce({ exitCode: 19, stdout: '', stderr: 'denied' });
    const failed = await (worker as any)._validatedCall({ command: 'protected-op', target: 'vm' });
    expect(failed).toMatchObject({ successBoolean: false, responseString: 'Command failed with exit code 19:\ndenied' });

    f.runCommand.mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout] Command timed out after 1000 ms (killed).' });
    const timedOut = await (worker as any)._validatedCall({ command: 'slow-op', timeout: 1_000, target: 'vm' });
    expect(timedOut.successBoolean).toBe(false);
    expect(timedOut.responseString).toContain('exit code -1');
    expect(timedOut.responseString).toContain('[timeout]');
  });

  it('keeps exechost on its existing host-access gate and does not acquire the VM target', async() => {
    // risk: host boundary — VM access must not change exechost or its existing preference gate.
    const worker = new ExecHostWorker();
    await (worker as any)._validatedCall({ command: 'printf host' });
    expect(f.isHostAccessEnabled).toHaveBeenCalledOnce();
    const call = f.runCommand.mock.calls[0];
    expect(call[0]).toBe(process.env.SHELL?.startsWith('/') ? process.env.SHELL : '/bin/bash');
    expect(call[1]).toEqual(['-lc', 'printf host']);
    expect(call[2]).not.toHaveProperty('target');
    expect(call[2]).not.toHaveProperty('runInGuest');
  });

  it('still refuses exechost when the existing host-access setting is off', async() => {
    // risk: host boundary — introducing a VM route must not bypass exechost's host preference.
    f.isHostAccessEnabled.mockResolvedValueOnce(false);
    const worker = new ExecHostWorker();

    const result = await (worker as any)._validatedCall({ command: 'printf host' });

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).toBe('Host access disabled');
    expect(f.runCommand).not.toHaveBeenCalled();
  });

  it('keeps exec on its existing write placement without adding an approval gate', () => {
    // risk: availability — an explicit VM target must preserve existing exec availability.
    const manifest = metaToolManifests.find(entry => entry.name === 'exec')!;
    const placement = resolveToolPlacement(manifest);

    expect(manifest.schemaDef.target.enum).toEqual(['vm']);
    expect(placement.sideEffect).toBe('write');
    expect(requiresApproval(placement.sideEffect)).toBe(false);
  });

  it('redacts environment assignments and common credentials from VM audit records', async() => {
    // risk: privacy — audit records need useful command text without persisting secret values.
    const topic = { info: vi.fn() };
    const logger = new ExecVmAuditLogger(() => topic as any);
    const command = `export API_TOKEN='fixture-env-token' && curl --password 'fixture-password' --token=fixture-option-token -H 'Authorization: Bearer fixture-bearer' -H 'X-API-Key: fixture-header-token' --data '{"refresh_token":"fixture-json-token"}' 'https://service.invalid/?access_token=fixture-query-token'`;

    await logger.record('agent-17', 'job-42', command);

    const rendered = topic.info.mock.calls[0].join(' ');
    for (const secret of ['fixture-env-token', 'fixture-password', 'fixture-option-token', 'fixture-bearer', 'fixture-header-token', 'fixture-json-token', 'fixture-query-token']) {
      expect(rendered).not.toContain(secret);
    }
    expect(rendered).toContain('agent-17');
    expect(rendered).toContain('job-42');
    expect(rendered).toContain('[REDACTED]');
  });

  it('redacts shell commands and stdin from conversation log payloads', () => {
    // risk: privacy — a command or input must not leak through normal conversation logs.
    const args = { command: 'fixture-command-token', cmd: 'fixture-alias-token', stdin: 'fixture-stdin-token', cwd: '/safe/path' };

    expect(redactToolArgs('exec', args)).toEqual({ command: '[REDACTED]', cmd: '[REDACTED]', stdin: '[REDACTED]', cwd: '/safe/path' });
    expect(redactToolArgs('meta_exec', args)).toEqual({ command: '[REDACTED]', cmd: '[REDACTED]', stdin: '[REDACTED]', cwd: '/safe/path' });
    expect(JSON.stringify(redactToolArgs('exec', args))).not.toContain('fixture-');
  });
});
