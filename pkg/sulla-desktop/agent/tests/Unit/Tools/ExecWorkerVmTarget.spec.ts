// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { ExecVmAuditLogger, type ExecVmAuditPort } from '../../../tools/meta/ExecVmAuditLogger';
import { ExecWorker, type ExecCliSession, type ExecCliSessionRegistrar } from '../../../tools/meta/exec';
import { metaToolManifests } from '../../../tools/meta/manifests';
import { resolveToolPlacement, requiresApproval } from '../../../tools/toolPlacement';
import type { BaseThreadState } from '../../../nodes/Graph';
import type { CommandRunnerOptions, runCommand } from '../../../tools/util/CommandRunner';

type CommandResult = { stdout: string; stderr: string; exitCode: number };

/** In-process runner port for testing ExecWorker's target selection and output mapping. */
class CommandRunnerFixture {
  readonly calls: Array<{ command: string; args: string[]; options: CommandRunnerOptions }> = [];
  readonly results: CommandResult[] = [];

  readonly run = async(command: string, args: string[], options: CommandRunnerOptions = {}): Promise<CommandResult> => {
    this.calls.push({ command, args, options });
    return this.results.shift() ?? { stdout: 'command output', stderr: '', exitCode: 0 };
  };
}

class SessionRegistrarFixture implements ExecCliSessionRegistrar {
  readonly calls: Array<{ state: BaseThreadState; ttlMs: number }> = [];
  session: ExecCliSession | undefined;

  async register(state: BaseThreadState, ttlMs: number): Promise<ExecCliSession | undefined> {
    this.calls.push({ state, ttlMs });
    return this.session;
  }
}

class AuditLoggerFixture implements ExecVmAuditPort {
  readonly records: Array<[string | undefined, string | undefined, string]> = [];
  async record(agentId: string | undefined, jobId: string | undefined, command: string): Promise<void> {
    this.records.push([agentId, jobId, command]);
  }
}

function createWorker(
  commandRunner: CommandRunnerFixture,
  auditLogger: ExecVmAuditPort = new AuditLoggerFixture(),
  sessionRegistrar: ExecCliSessionRegistrar = new SessionRegistrarFixture(),
): ExecWorker {
  return new ExecWorker(() => commandRunner.run as typeof runCommand, auditLogger, sessionRegistrar);
}

describe('explicit VM target on exec', () => {
  it('keeps ordinary worker exec container-bound unless target vm is explicitly requested', async() => {
    // risk: isolation — default exec must stay in the worker container and VM use must be opt-in.
    const commands = new CommandRunnerFixture();
    const audit = new AuditLoggerFixture();
    const worker = createWorker(commands, audit);
    worker.executionContext = { agent_id: 'signed-agent', job_id: 'signed-job' } as any;
    worker.setState({ metadata: { agentId: 'state-agent', jobId: 'state-job' } } as any);

    const ordinary = await (worker as any)._validatedCall({ command: 'pwd' });
    expect(ordinary).toMatchObject({ successBoolean: true, responseString: 'command output' });
    expect(commands.calls[0]).toEqual({
      command: 'pwd', args: [], options: expect.objectContaining({ runInGuest: true }),
    });
    expect(commands.calls[0].options).not.toHaveProperty('target');
    expect(audit.records).toEqual([]);

    const vm = await (worker as any)._validatedCall({
      command: 'pwd', cwd: '/vm workspace', timeout: 60_000, stdin: 'input', target: 'vm',
    });
    expect(vm).toMatchObject({ successBoolean: true, responseString: 'command output' });
    expect(commands.calls[1]).toEqual({
      command: 'cd /vm workspace && pwd', args: [], options: {
        timeoutMs: 60_000, maxOutputChars: 160_000, runInGuest: true, target: 'vm', stdin: 'input',
      },
    });
    expect(audit.records).toEqual([['signed-agent', 'signed-job', 'pwd']]);
  });

  it('preserves CLI session identity and revokes the lease after an explicit VM command', async() => {
    // risk: identity integrity — VM CLI tool calls must remain attached to the invoking agent thread.
    const commands = new CommandRunnerFixture();
    const registrar = new SessionRegistrarFixture();
    const revoked: string[] = [];
    const prepared: string[] = [];
    registrar.session = {
      id: 'fixture-session',
      prepareCliLease: async() => { prepared.push('prepared'); },
      revoke: () => { revoked.push('revoked'); },
    };
    const worker = createWorker(commands, new AuditLoggerFixture(), registrar);
    const state = { metadata: { threadId: 'worker-thread' } } as any;
    worker.setState(state);

    await (worker as any)._validatedCall({ command: 'sulla meta/ask_user_question {}', target: 'vm' });

    expect(registrar.calls).toEqual([{ state, ttlMs: 180_000 }]);
    expect(prepared).toEqual(['prepared']);
    expect(commands.calls[0].command).toContain("export SULLA_TOOL_SESSION='fixture-session'; sulla meta/ask_user_question {}");
    expect(commands.calls[0].options).toMatchObject({ runInGuest: true, target: 'vm' });
    expect(revoked).toEqual(['revoked']);
  });

  it('surfaces non-zero exit codes and timeout results without converting them to success', async() => {
    // risk: execution correctness — VM command failures and timeouts must remain visible to the caller.
    const commands = new CommandRunnerFixture();
    const worker = createWorker(commands);
    commands.results.push({ exitCode: 19, stdout: '', stderr: 'denied' });
    const failed = await (worker as any)._validatedCall({ command: 'protected-op', target: 'vm' });
    expect(failed).toMatchObject({ successBoolean: false, responseString: 'Command failed with exit code 19:\ndenied' });

    commands.results.push({ exitCode: -1, stdout: '', stderr: '[timeout] Command timed out after 1000 ms (killed).' });
    const timedOut = await (worker as any)._validatedCall({ command: 'slow-op', timeout: 1_000, target: 'vm' });
    expect(timedOut.successBoolean).toBe(false);
    expect(timedOut.responseString).toContain('exit code -1');
    expect(timedOut.responseString).toContain('[timeout]');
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
    const messages: string[] = [];
    const logger = new ExecVmAuditLogger(() => ({ info: (...values: unknown[]) => { messages.push(values.join(' ')); } } as any));
    const command = `export API_TOKEN='fixture-env-token' && curl --password 'fixture-password' --token=fixture-option-token -H 'Authorization: Bearer fixture-bearer' -H 'X-API-Key: fixture-header-token' --data '{"refresh_token":"fixture-json-token"}' 'https://service.invalid/?access_token=fixture-query-token'`;

    await logger.record('agent-17', 'job-42', command);

    const rendered = messages.join(' ');
    for (const secret of ['fixture-env-token', 'fixture-password', 'fixture-option-token', 'fixture-bearer', 'fixture-header-token', 'fixture-json-token', 'fixture-query-token']) {
      expect(rendered).not.toContain(secret);
    }
    expect(rendered).toContain('agent-17');
    expect(rendered).toContain('job-42');
    expect(rendered).toContain('[REDACTED]');
  });
});
