// SPDX-License-Identifier: GPL-2.0-or-later
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentContainerCliSelfCheck, AgentCliSelfCheckError } from '../../../services/AgentContainerCliSelfCheck';
import { AgentSessionDirectory } from '../../../services/AgentSessionDirectory';

// Runs the real CLI script and the real lease loader. Only their absolute paths move into a temp dir,
// `/proc` becomes a fake tree (so the ancestor walk also runs on macOS) and `curl` records the identity it was given.
const ENV = AgentSessionDirectory.ENV;
let root = '';
let cli = '';
const local = (containerPath: string) => containerPath.replace('/run/secrets', path.join(root, 'secrets'));
const shared = (name: string) => `${ AgentSessionDirectory.SHARED_ROOT }/${ name }`;

function lease(containerPath: string, owner: string) {
  mkdirSync(local(containerPath), { recursive: true });
  writeFileSync(path.join(local(containerPath), 'SULLA_TOOL_SESSION'), `session-${ owner }`);
  writeFileSync(path.join(local(containerPath), 'SULLA_API_TOKEN'), `token-${ owner }`);
}

/** `claude`: the variable is in the CLI's own env. `codex`: the shell scrubbed it and only an ancestor process has it. */
function call(shell: 'claude' | 'codex', env: Record<string, string>) {
  const base = {
    PATH: `${ path.join(root, 'bin') }:${ process.env.PATH }`, HOME: root, ROOT: root, CLI: cli,
    SULLA_CONTAINER_CLI: '1', SULLA_TOOL_API_URL: 'http://tools.fixture',
  };
  const setting = env[ENV] === undefined ? undefined : local(env[ENV]);
  const inner = 'mkdir -p "$ROOT/proc/$$"; : > "$ROOT/proc/$$/status"; exec sh "$CLI" files/collections "{}"';
  if (shell === 'claude') {
    return spawnSync('sh', ['-c', inner], { env: { ...base, ...(setting === undefined ? {} : { [ENV]: setting }) }, encoding: 'utf8' });
  }
  const outer = [
    'mkdir -p "$ROOT/proc/$$"',
    'printf "PPid:\\t1\\n" > "$ROOT/proc/$$/status"',
    setting === undefined ? ': > "$ROOT/proc/$$/environ"' : `printf 'HOME=/x\\0${ ENV }=%s\\0' "$SETTING" > "$ROOT/proc/$$/environ"`,
    'sh -c "$INNER"',
    'exit $?',
  ].join('; ');
  return spawnSync('sh', ['-c', outer], { env: { ...base, INNER: inner, SETTING: setting ?? '' }, encoding: 'utf8' });
}

describe('sulla CLI session directory', () => {
  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'sulla-session-dir-'));
    lease(AgentSessionDirectory.DEFAULT, 'single');
    lease(shared('job1.jti'), 'job1');
    lease(shared('job2.jti'), 'job2');
    lease(`${ shared('job1.jti') }/nested`, 'nested');
    lease('/run/secrets/other', 'other');
    symlinkSync(local(shared('job2.jti')), local(shared('linked')));
    mkdirSync(path.join(root, 'bin'));
    writeFileSync(path.join(root, 'bin', 'curl'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ROOT/curl-args"\n', { mode: 0o755 });
    const rewrite = (source: string) => source
      .replaceAll('/usr/local/libexec/sulla-secret-env.sh', path.join(process.cwd(), 'services/sulla-agent/secret-env.sh'))
      .replaceAll('/run/secrets', path.join(root, 'secrets'))
      .replaceAll('/proc/', `${ path.join(root, 'proc') }/`);
    cli = path.join(root, 'sulla');
    writeFileSync(cli, rewrite(readFileSync(path.join(process.cwd(), 'resources/darwin/bin/sulla'), 'utf8')));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // Story: every agent's sulla calls work, and act as that agent, in its own container and in a shared one
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief
  // Catches: the CLI refusing its own default folder; a session acting as another agent; launcher and CLI paths drifting apart
  it.each([
    ['single, fresh', AgentSessionDirectory.environment(AgentSessionDirectory.DEFAULT), 'single'],
    ['single, resumed with the default named in its container env', { [ENV]: AgentSessionDirectory.DEFAULT }, 'single'],
    ['shared, fresh', AgentSessionDirectory.environment(shared('job1.jti')), 'job1'],
    ['shared, resumed under a new lease dir', AgentSessionDirectory.environment(shared('job2.jti')), 'job2'],
  ] as const)('%s: Claude and Codex shells both use their own lease', (_name, env, owner) => {
    for (const shell of ['claude', 'codex'] as const) {
      rmSync(path.join(root, 'curl-args'), { force: true });
      const result = call(shell, env);
      expect(result.status, result.stderr).toBe(0);
      const args = readFileSync(path.join(root, 'curl-args'), 'utf8').split('\n');
      expect(args).toContain(`Authorization: Bearer token-${ owner }`);
      expect(args).toContain(`X-Sulla-Tool-Session: session-${ owner }`);
    }
  });

  // Story: one agent can never use another agent's identity
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief
  // Catches: a symlink, traversal, nested, outside, missing or empty value being used, or falling back to the default
  it.each([
    ['a symlink to another session', shared('linked')],
    ['.', shared('.')],
    ['..', shared('..')],
    ['traversal into another folder', shared('../other')],
    ['traversal from the default', `${ AgentSessionDirectory.DEFAULT }/../sulla-ws/job2.jti`],
    ['a trailing slash on the default', `${ AgentSessionDirectory.DEFAULT }/`],
    ['a nested path', shared('job1.jti/nested')],
    ['the shared root itself', shared('')],
    ['another folder in /run/secrets', '/run/secrets/other'],
    ['a path outside /run/secrets', '/tmp'],
    ['a missing session', shared('missing')],
    ['an empty value', ''],
  ])('refuses %s in both shells without calling the API', (_name, value) => {
    for (const shell of ['claude', 'codex'] as const) {
      rmSync(path.join(root, 'curl-args'), { force: true });
      const result = call(shell, { [ENV]: value });
      expect(result.status).toBe(77);
      expect(result.stderr).toContain(`${ ENV } is set but is neither`);
      expect(() => readFileSync(path.join(root, 'curl-args'))).toThrow();
    }
  });

  it('refuses the default when it is a symlink or missing', () => {
    const directory = local(AgentSessionDirectory.DEFAULT);
    rmSync(directory, { recursive: true });
    try {
      expect(call('claude', { [ENV]: AgentSessionDirectory.DEFAULT }).status).toBe(77);
      symlinkSync(local(shared('job2.jti')), directory);
      expect(call('claude', { [ENV]: AgentSessionDirectory.DEFAULT }).status).toBe(77);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      lease(AgentSessionDirectory.DEFAULT, 'single');
    }
  });
});

describe('agent container CLI self-check', () => {
  const check = (exec: () => Promise<{ stdout: string; stderr: string }>) => new AgentContainerCliSelfCheck(exec, async() => undefined);
  const reply = (body: unknown) => async() => ({ stdout: JSON.stringify(body), stderr: '' });

  // Story: an agent never runs while every one of its tool calls silently fails
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief
  // Catches: a refused CLI passing the check, or a rejected token hidden behind curl's exit 0
  it('reports the CLI error text when the CLI refuses', async() => {
    const exec = vi.fn(async() => { throw Object.assign(new Error('exited 77'), { exitCode: 77, stderr: 'No current lease for this tool session' }) });
    const error = await check(exec).run(['-i', 'pod']).catch(e => e);
    expect(error).toBeInstanceOf(AgentCliSelfCheckError);
    expect(error.message).toContain('No current lease for this tool session');
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('fails on a rejected token although the CLI exits 0', async() => {
    await expect(check(reply({ success: false, error: { code: 'expired', message: 'Capability expired' } })).run(['-i', 'pod']))
      .rejects.toThrow('expired: Capability expired');
  });

  it('passes a working call, and an agent whose tool list leaves the checked tool out', async() => {
    await expect(check(reply({ success: true, result: [] })).run(['-i', 'pod'])).resolves.toBeUndefined();
    await expect(check(reply({ success: false, error: { code: 'scope', message: 'not allowed' } })).run(['-i', 'pod'])).resolves.toBeUndefined();
  });

  // Catches: an empty or unrecognised reply being read as a working CLI
  it.each([
    ['an empty reply', ''],
    ['a reply that is not JSON', '<html>502 Bad Gateway</html>'],
    ['JSON without a success flag', '{"message":"ok"}'],
    ['a success flag that is not a boolean', '{"success":"true"}'],
    ['JSON that is not an object', 'null'],
  ])('fails closed on %s', async(_name, stdout) => {
    await expect(check(async() => ({ stdout, stderr: '' })).run(['-i', 'pod'])).rejects.toBeInstanceOf(AgentCliSelfCheckError);
  });

  // Catches: a CLI that hangs being treated as working, so the agent starts anyway
  it('fails when the call times out on every attempt', async() => {
    const exec = vi.fn(async() => { throw Object.assign(new Error('x'), { exitCode: 124, stderr: '' }) });
    await expect(check(exec).run(['-i', 'pod'])).rejects.toMatchObject({ name: 'AgentCliSelfCheckError', cliError: 'the call timed out' });
  });

  it('recovers when a later attempt works', async() => {
    const exec = vi.fn(reply({ success: true })).mockRejectedValueOnce(Object.assign(new Error('x'), { exitCode: 7, stderr: '' }));
    await expect(check(exec).run(['-i', 'pod'])).resolves.toBeUndefined();
  });

  it('never puts a secret in the error text', async() => {
    const token = `${ 'a'.repeat(30) }.${ 'b'.repeat(30) }.${ 'c'.repeat(30) }`;
    const stderr = `refused Bearer abcdefgh123 ${ token } session known-session-id token=hunter2 at ${ shared('job1.jti') }`;
    const error = await check(async() => { throw Object.assign(new Error('x'), { exitCode: 77, stderr }) }).run(['-i', 'pod'], ['known-session-id']).catch(e => e);
    for (const secret of ['abcdefgh123', token, 'known-session-id', 'hunter2']) expect(error.message).not.toContain(secret);
    expect(error.message).toContain(shared('job1.jti'));
  });

  it('is still found when a failed cleanup wrapped it', () => {
    const inner = new AgentCliSelfCheckError('x');
    expect(AgentCliSelfCheckError.find(new AggregateError([inner, new Error('cleanup')]))).toBe(inner);
    expect(AgentCliSelfCheckError.find(new Error('other'))).toBeUndefined();
  });
});
