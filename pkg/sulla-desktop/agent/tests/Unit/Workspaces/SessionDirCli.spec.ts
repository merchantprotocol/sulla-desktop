// SPDX-License-Identifier: GPL-2.0-or-later
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
function call(shell: 'claude' | 'codex', env: Record<string, string>, extra: Record<string, string> = {}) {
  const base = {
    PATH: `${ path.join(root, 'bin') }:${ process.env.PATH }`, HOME: root, ROOT: root, CLI: cli,
    SULLA_CONTAINER_CLI: '1', SULLA_TOOL_API_URL: 'http://tools.fixture', ...extra,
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
  ] as const)('%s: Claude and Codex shells both use their own lease', (name, env, owner) => {
    // A single-agent container has no shared-session root at all.
    const sharedRoot = local(AgentSessionDirectory.SHARED_ROOT);
    const hidden = `${ sharedRoot }.hidden`;
    if (name.startsWith('single')) renameSync(sharedRoot, hidden);
    try {
    for (const shell of ['claude', 'codex'] as const) {
      rmSync(path.join(root, 'curl-args'), { force: true });
      const result = call(shell, env);
      expect(result.status, result.stderr).toBe(0);
      const args = readFileSync(path.join(root, 'curl-args'), 'utf8').split('\n');
      expect(args).toContain(`Authorization: Bearer token-${ owner }`);
      expect(args).toContain(`X-Sulla-Tool-Session: session-${ owner }`);
    }
    } finally {
      if (name.startsWith('single')) renameSync(hidden, sharedRoot);
    }
  });

  // Story: one agent can never use another agent's identity in a shared workspace
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: a shared-workspace shell that lost its session dir falling back to the default or ambient identity
  it.each([
    ['names no session dir', {}],
    ['names the default dir', { [ENV]: AgentSessionDirectory.DEFAULT }],
  ] as const)('refuses a shared-workspace shell that %s, even with a forged tool session', (_name, env) => {
    for (const shell of ['claude', 'codex'] as const) {
      rmSync(path.join(root, 'curl-args'), { force: true });
      const result = call(shell, env, { SULLA_TOOL_SESSION: 'session-job2' });
      expect(result.status).toBe(77);
      expect(result.stderr).toContain('No current lease');
      expect(() => readFileSync(path.join(root, 'curl-args'))).toThrow();
    }
  });

  // Story: one agent can never use another agent's identity in a shared workspace
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: pointing at a sibling's owner-only session dir and riding on an inherited or forged token
  it.skipIf(process.getuid?.() === 0).each(['SULLA_TOOL_SESSION', 'SULLA_API_TOKEN'])(
    'refuses a sibling session whose %s this user cannot read', (file) => {
      const protectedFile = path.join(local(shared('job2.jti')), file);
      chmodSync(protectedFile, 0o000);
      try {
        for (const shell of ['claude', 'codex'] as const) {
          const attempts: Array<Record<string, string>> = [{}, { SULLA_TOOL_SESSION: 'session-job2', SULLA_API_TOKEN: 'token-job1' }];
          for (const forged of attempts) {
            rmSync(path.join(root, 'curl-args'), { force: true });
            const result = call(shell, { [ENV]: shared('job2.jti') }, forged);
            expect(result.status, result.stderr).toBe(77);
            expect(() => readFileSync(path.join(root, 'curl-args'))).toThrow();
          }
        }
      } finally {
        chmodSync(protectedFile, 0o644);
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
