// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { GitMirrorCache, type GitMirrorGuestRunner } from '../../../services/gitCache/GitMirrorCache';

const fakes = vi.hoisted(() => ({ info: vi.fn() }));

vi.mock('@pkg/utils/logging', () => ({ default: { background: { info: fakes.info } } }));
vi.mock('../../../services/GuestRuntimeTransport', () => ({
  GUEST_RUNTIME_ROOT: '/mnt/data/sulla/runtime',
  ensureGuestRuntimeDirectory: vi.fn(async() => '/mnt/data/sulla/runtime/git-cache'),
  runGuest: vi.fn(),
}));

interface Fixture {
  root: string;
  source: string;
  working: string;
  cacheRoot: string;
}

const fixtures: string[] = [];

afterEach(async() => {
  await Promise.all(fixtures.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.clearAllMocks();
});

describe('GitMirrorCache', () => {
  it('keeps the integration credential out of command arguments and mirror config while disabling object pruning', async() => {
    // risk: credential disclosure or pruning objects still referenced by worker clones through alternates.
    const fixture = await createFixture();
    const token = 'synthetic-github-pat-not-for-logs';
    const calls: Array<{ args: string[]; input?: string | Buffer }> = [];
    const cache = createCache(fixture, async(args, input) => {
      calls.push({ args: [...args], input });
      return await runGuest(args, input);
    }, async() => token);

    const mirror = await cache.ensure('acme', 'repo');
    const config = await readFile(path.join(mirror, 'config'), 'utf8');

    expect(await git(mirror, 'config', '--local', '--get', 'remote.origin.url')).toBe(fixture.source);
    expect(await git(mirror, 'config', '--local', '--get', 'gc.auto')).toBe('0');
    expect(await git(mirror, 'config', '--local', '--get', 'gc.pruneExpire')).toBe('never');
    expect(config).not.toContain(token);
    expect(JSON.stringify(calls.map(call => call.args))).not.toContain(token);
    expect(calls.some(call => call.input === token)).toBe(true);
    const record = JSON.parse(String(fakes.info.mock.calls.at(-1)?.[0]));
    expect(record).toMatchObject({ component: 'agent.git-mirror-cache', repository: 'acme/repo', outcome: 'ready', mirrorCount: 1 });
    expect(record.mirrorBytes).toBeGreaterThan(0);
  });

  it('serializes concurrent ensures across cache instances for the same repository', async() => {
    // risk: simultaneous worker launches race through an initial mirror clone and leave a partial or nested bare repo.
    const fixture = await createFixture();
    const token = 'synthetic-github-pat-not-for-logs';
    const tokenProvider = async() => {
      await new Promise(resolve => setTimeout(resolve, 40));
      return token;
    };
    const cacheA = createCache(fixture, runGuest, tokenProvider);
    const cacheB = createCache(fixture, runGuest, tokenProvider);

    const [first, second] = await Promise.all([
      cacheA.ensure('acme', 'repo'),
      cacheB.ensure('acme', 'repo'),
    ]);

    expect(first).toBe(second);
    expect(await git(first, 'rev-parse', '--is-bare-repository')).toBe('true');
    const contents = await readdir(path.dirname(first));
    expect(contents).toContain('repo.git');
    expect(contents.some(name => name.includes('.repo.git.tmp.'))).toBe(false);
  });

  it('refreshes stale mirrors and records size/count again for each ensure', async() => {
    // risk: a repeat clone borrows a stale commit graph instead of the repository's current refs.
    const fixture = await createFixture();
    const cache = createCache(fixture, runGuest, async() => 'synthetic-github-pat-not-for-logs');
    const mirror = await cache.ensure('acme', 'repo');
    const before = await git(mirror, 'rev-parse', 'refs/heads/main');

    await writeFile(path.join(fixture.working, 'next.txt'), 'new commit\n');
    await git(fixture.working, 'add', 'next.txt');
    await git(fixture.working, 'commit', '-m', 'advance source');
    await git(fixture.working, 'push', fixture.source, 'HEAD:refs/heads/main');
    await writeFile(path.join(mirror, 'sulla-cache-last-refresh'), '1\n');

    await cache.ensure('acme', 'repo');
    const after = await git(mirror, 'rev-parse', 'refs/heads/main');

    expect(after).not.toBe(before);
    expect(after).toBe(await git(undefined, '--git-dir', fixture.source, 'rev-parse', 'refs/heads/main'));
    const records = fakes.info.mock.calls.map(([message]) => JSON.parse(String(message)));
    expect(records).toHaveLength(2);
    expect(records.every(record => record.mirrorCount === 1 && record.mirrorBytes > 0)).toBe(true);
  });

  // Story: Git-cache maintenance never prunes objects because container clones may borrow them through alternates
  // Asked: 2026-12-10 · Source: Jonathon storage-retention review R2 relayed by Coding Manager
  // Catches: pack consolidation dropping an unreachable object that an agent container still depends on
  it('keeps unreachable objects while consolidating accumulated packs', async() => {
    const fixture = await createFixture();
    const cache = createCache(fixture, runGuest, async() => 'synthetic-github-pat-not-for-logs');
    const mirror = await cache.ensure('acme', 'repo');
    let borrowedObject = '';

    for (let index = 0; index < 10; index += 1) {
      const objectFile = path.join(fixture.root, `borrowed-${ index }.txt`);
      await writeFile(objectFile, `borrowed object ${ index }\n`);
      const objectId = await git(mirror, 'hash-object', '-w', objectFile);
      if (index === 0) borrowedObject = objectId;
      await runGuest(['git', '-C', mirror, 'pack-objects', path.join(mirror, 'objects/pack/pack')], `${ objectId }\n`);
      await rm(path.join(mirror, 'objects', objectId.slice(0, 2), objectId.slice(2)), { force: true });
    }

    const [result] = await cache.maintain();

    expect(result).toMatchObject({ repository: 'acme/repo', status: 'repacked', packsBefore: 10 });
    await expect(git(mirror, 'cat-file', '-e', borrowedObject)).resolves.toBe('');
  });
});

function createCache(fixture: Fixture, run: GitMirrorGuestRunner, tokenProvider: () => Promise<string | undefined>): GitMirrorCache {
  return new GitMirrorCache({
    runGuest: run,
    ensureCacheRoot: async() => { await mkdir(fixture.cacheRoot, { recursive: true }); },
    usesVaultAuthority: () => false,
    getIntegrationToken: tokenProvider,
    cacheRoot: fixture.cacheRoot,
    remoteUrl: () => fixture.source,
    logger: { info: fakes.info },
    refreshIntervalSeconds: 900,
  });
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sulla-git-mirror-cache-'));
  fixtures.push(root);
  const source = path.join(root, 'source.git');
  const working = path.join(root, 'working');
  const cacheRoot = path.join(root, 'cache');
  await mkdir(working, { recursive: true });
  await git(undefined, 'init', '--bare', source);
  await git(undefined, 'init', working);
  await git(working, 'config', 'user.name', 'Sulla Test');
  await git(working, 'config', 'user.email', 'sulla-test@example.invalid');
  await writeFile(path.join(working, 'tracked.txt'), 'cache seed\n');
  await git(working, 'add', 'tracked.txt');
  await git(working, 'commit', '-m', 'seed source mirror');
  await git(working, 'push', source, 'HEAD:refs/heads/main');
  return { root, source, working, cacheRoot };
}

async function git(cwd: string | undefined, ...args: string[]): Promise<string> {
  const commandArgs = cwd ? ['-C', cwd, ...args] : args;
  const result = await runGuest(['git', ...commandArgs]);
  return result.trim();
}

async function runGuest(args: string[], input?: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr || `${ args[0] } exited ${ code }`)));
    if (input === undefined) child.stdin?.end();
    else child.stdin?.end(input);
  });
}
