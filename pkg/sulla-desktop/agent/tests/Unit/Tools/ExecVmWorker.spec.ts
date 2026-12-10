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
import { ExecHostWorker } from '../../../tools/meta/exechost';
import { ExecVmWorker } from '../../../tools/meta/exec_vm';
import { metaToolManifests } from '../../../tools/meta/manifests';
import { resolveToolPlacement, requiresApproval } from '../../../tools/toolPlacement';
import { redactToolArgs } from '../../../tools/toolCardFormatters';

describe('explicit VM shell tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    f.runCommand.mockResolvedValue({ exitCode: 0, stdout: 'vm output', stderr: '' });
    f.isHostAccessEnabled.mockResolvedValue(true);
    f.registerSession.mockReturnValue({ id: 'fixture-session', revoke: f.revoke });
  });

  it('routes through the VM target and carries agent/job identity with a seconds timeout', async() => {
    // risk: isolation — the VM tool must explicitly choose VM while ordinary exec remains container-local.
    const audit = { record: f.record };
    const worker = new ExecVmWorker(f.runCommand as any, audit);
    worker.executionContext = { agent_id: 'signed-agent', job_id: 'signed-job' } as any;
    worker.setState({ metadata: { agentId: 'state-agent', jobId: 'state-job' } } as any);

    const result = await (worker as any)._validatedCall({ command: 'pwd', cwd: '/vm workspace', timeoutSec: 60, stdin: 'input' });

    expect(result).toMatchObject({ successBoolean: true, responseString: 'vm output' });
    expect(f.runCommand).toHaveBeenCalledWith("cd '/vm workspace' && pwd", [], {
      timeoutMs: 60_000, maxOutputChars: 160_000, target: 'vm', stdin: 'input',
    });
    expect(f.record).toHaveBeenCalledWith('signed-agent', 'signed-job', 'pwd');
  });

  it('preserves CLI session identity and revokes the lease after execution', async() => {
    // risk: identity integrity — VM CLI tool calls must stay attached to the invoking agent thread.
    const worker = new ExecVmWorker(f.runCommand as any, { record: f.record });
    const state = { metadata: { threadId: 'worker-thread' } } as any;
    worker.setState(state);

    await (worker as any)._validatedCall({ command: 'sulla meta/ask_user_question {}' });

    expect(f.registerSession).toHaveBeenCalledWith(state, expect.any(Number));
    expect(f.runCommand).toHaveBeenCalledWith(
      expect.stringContaining("export SULLA_TOOL_SESSION='fixture-session'; sulla meta/ask_user_question {}"),
      [], expect.objectContaining({ target: 'vm' }),
    );
    expect(f.revoke).toHaveBeenCalledOnce();
  });

  it('surfaces non-zero exit codes and timeout results using the exec response shape', async() => {
    // risk: execution correctness — VM command failures must not look like successful output.
    const worker = new ExecVmWorker(f.runCommand as any, { record: f.record });
    f.runCommand.mockResolvedValueOnce({ exitCode: 19, stdout: '', stderr: 'denied' });
    const failed = await (worker as any)._validatedCall({ command: 'protected-op' });
    expect(failed).toMatchObject({ successBoolean: false, responseString: 'Command failed with exit code 19:\ndenied' });

    f.runCommand.mockResolvedValueOnce({ exitCode: -1, stdout: '', stderr: '[timeout] Command timed out after 1000 ms (killed).' });
    const timedOut = await (worker as any)._validatedCall({ command: 'slow-op', timeoutSec: 1 });
    expect(timedOut.successBoolean).toBe(false);
    expect(timedOut.responseString).toContain('exit code -1');
    expect(timedOut.responseString).toContain('[timeout]');
  });

  it('keeps exechost on its existing host-access gate and does not add a VM override', async() => {
    // risk: host boundary — the VM route must not change exechost or its existing preference gate.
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
    // risk: host boundary — introducing VM access must not bypass exechost's host preference.
    f.isHostAccessEnabled.mockResolvedValueOnce(false);
    const worker = new ExecHostWorker();

    const result = await (worker as any)._validatedCall({ command: 'printf host' });

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).toBe('Host access disabled');
    expect(f.runCommand).not.toHaveBeenCalled();
  });

  it('makes the desktop-local VM tool available without adding a confirmation gate', () => {
    // risk: availability — the explicit route must preserve exec's existing local write behavior.
    const manifest = metaToolManifests.find(entry => entry.name === 'exec_vm')!;
    const placement = resolveToolPlacement(manifest);

    expect(manifest.executionTarget).toBe('desktop-local');
    expect(placement.sideEffect).toBe('write');
    expect(placement.relayable).toBe(false);
    expect(requiresApproval(placement.sideEffect)).toBe(false);
  });

  it('redacts environment and credential values from the VM audit topic log', () => {
    // risk: privacy — audit records need useful command text without persisting secret values.
    const topic = { info: vi.fn() };
    const logger = new ExecVmAuditLogger(() => topic as any);
    const command = `export API_TOKEN='fixture-env-token' && curl --password 'fixture-password' --token=fixture-option-token -H 'Authorization: Bearer fixture-bearer' --data '{"refresh_token":"fixture-json-token"}' 'https://service.invalid/?access_token=fixture-query-token'`;

    logger.record('agent-17', 'job-42', command);

    const rendered = topic.info.mock.calls[0].join(' ');
    for (const secret of ['fixture-env-token', 'fixture-password', 'fixture-option-token', 'fixture-bearer', 'fixture-json-token', 'fixture-query-token']) {
      expect(rendered).not.toContain(secret);
    }
    expect(rendered).toContain('agent-17');
    expect(rendered).toContain('job-42');
    expect(rendered).toContain('[REDACTED]');
  });

  it('redacts command and stdin fields from conversation log payloads', () => {
    // risk: privacy — normal conversation logs must not retain VM command payloads or stdin.
    const redacted = redactToolArgs('exec_vm', {
      command: 'fixture-command-token', cmd: 'fixture-alias-token', stdin: 'fixture-stdin-token', cwd: '/safe/path',
    }) as Record<string, unknown>;

    expect(redacted).toEqual({ command: '[REDACTED]', cmd: '[REDACTED]', stdin: '[REDACTED]', cwd: '/safe/path' });
    expect(JSON.stringify(redacted)).not.toContain('fixture-');
  });
});
