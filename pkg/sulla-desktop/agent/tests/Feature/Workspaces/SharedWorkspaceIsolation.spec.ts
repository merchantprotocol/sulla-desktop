// SPDX-License-Identifier: GPL-2.0-or-later
// Runs the real root-side shell and Node helpers against a temp repo (Support/LocalWorkspaceHarness):
// everything here is what stops one agent's worktree from steering a root command.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CONTAINER_GIT_CACHE_ROOT } from '@pkg/agent/services/gitCache/GitCachePaths';
import {
  SharedWorkspaceSession, SharedWorkspaceSessionDirectories, WORKTREE_GIT_METADATA_READ, WORKTREE_GIT_SECURITY,
} from '@pkg/agent/services/workspaces/SharedWorkspaceSession';
import { WorkspaceOriginRefresher } from '@pkg/agent/services/workspaces/WorkspaceOriginRefresher';
import { LocalWorkspaceHarness } from '../../Support/LocalWorkspaceHarness';

const BRANCH = 'feat/x';
let h: LocalWorkspaceHarness;
let main = '';

beforeEach(async() => {
  h = new LocalWorkspaceHarness();
  await h.createWorkspace({ branches: { [BRANCH]: { 'a.txt': 'a\n' }, 'feat/read': { 'a.txt': 'a\n' } } });
  main = h.p(h.workspace.checkoutPath);
  h.alive.add('job-a');
});
afterEach(async() => { await h.cleanup() });

const attach = () => h.worktrees.attach(h.workspace, BRANCH, 'job-a');
const worktreeDir = () => h.p(h.layout.worktreePath(BRANCH));
const adminDir = () => fs.readFileSync(path.join(worktreeDir(), '.git'), 'utf8').trim().replace('gitdir: ', '');
const registered = () => execFileSync('git', ['-C', main, 'worktree', 'list'], { encoding: 'utf8' }).includes(worktreeDir());

/** Each way a session could rewrite the pointer files that root-side Git later follows. */
const TAMPERING: Array<[string, (gitfile: string, admin: string) => void]> = [
  ['.git is a symlink', (gitfile) => {
    fs.renameSync(gitfile, `${ gitfile }.real`);
    fs.symlinkSync(`${ gitfile }.real`, gitfile);
  }],
  ['.git is hard-linked elsewhere', gitfile => fs.linkSync(gitfile, path.join(h.tmp, 'second-name'))],
  ['.git is a FIFO', (gitfile) => {
    fs.rmSync(gitfile);
    execFileSync('mkfifo', [gitfile]);
  }],
  ['.git is larger than 4096 bytes', gitfile => fs.writeFileSync(gitfile, `gitdir: /${ 'x'.repeat(5000) }\n`)],
  ['.git has a second line', gitfile => fs.appendFileSync(gitfile, 'extra\n')],
  ['gitdir walks up with ..', (gitfile, admin) => fs.writeFileSync(gitfile, `gitdir: ${ admin }/../${ path.basename(admin) }\n`)],
  ['gitdir points outside the checkout', (gitfile, admin) => {
    const outside = path.join(h.tmp, 'fake-admin');
    fs.cpSync(admin, outside, { recursive: true });
    fs.writeFileSync(gitfile, `gitdir: ${ outside }\n`);
  }],
  ['the back-pointer names another worktree', (_gitfile, admin) => fs.writeFileSync(path.join(admin, 'gitdir'), `${ h.tmp }/other/.git\n`)],
  ['commondir points elsewhere', (_gitfile, admin) => fs.writeFileSync(path.join(admin, 'commondir'), `${ h.tmp }\n`)],
];

describe('a tampered worktree never steers root-side Git', () => {
  // Story: one agent can never use a shared workspace to make Sulla's root commands touch another agent's or the workspace's files
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: re-attach or detach following a swapped Git pointer, or deleting the work behind it
  it.each(TAMPERING)('refuses to resume or delete when %s', async(_name, tamper) => {
    const wt = await attach();
    fs.writeFileSync(path.join(worktreeDir(), 'work.txt'), 'unsaved\n');
    tamper(path.join(worktreeDir(), '.git'), adminDir());

    await expect(attach()).rejects.toThrow(/Refusing/);
    const [report] = await h.worktrees.detach('job-a');

    expect(report).toMatchObject({ removed: false, path: wt.path });
    expect(fs.readFileSync(path.join(worktreeDir(), 'work.txt'), 'utf8')).toBe('unsaved\n');
  });

  // Story: session setup never reads a planted pointer file as root
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: the bounded reader blocking on a FIFO or accepting a link, a huge file or a second line
  it('the pointer-file reader accepts one plain line and nothing else', () => {
    const file = (name: string) => path.join(h.tmp, name);
    const read = (name: string) => spawnSync(process.execPath, ['-e', WORKTREE_GIT_METADATA_READ, file(name)], { encoding: 'utf8', timeout: 5000 });
    fs.writeFileSync(file('ok'), 'gitdir: /x\n');
    fs.symlinkSync(file('ok'), file('link'));
    fs.writeFileSync(file('linked'), 'gitdir: /x\n');
    fs.linkSync(file('linked'), file('second'));
    execFileSync('mkfifo', [file('fifo')]);
    fs.writeFileSync(file('big'), 'x'.repeat(4097));
    fs.writeFileSync(file('lines'), 'a\nb\n');

    expect(read('ok').stdout).toBe('gitdir: /x\n');
    for (const bad of ['link', 'linked', 'fifo', 'big', 'lines']) {
      const result = read(bad);
      expect(result.status, bad).not.toBe(0);
      expect(result.status, `${ bad } hung`).not.toBeNull();
      expect(result.stdout, bad).toBe('');
    }
  });

  // Story: Git on a session's worktree never runs as root
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: a root-owned worktree making git_worktree execute session-controlled config as uid 0
  it('git_worktree refuses uid 0', () => {
    const result = spawnSync('sh', ['-c', `${ WORKTREE_GIT_SECURITY }\nowner_uid=0; git_worktree status`], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Refusing to run git_worktree as uid 0');
  });

  // Story: Git on a session's worktree runs as that session, not as root or a neighbour
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: inspection or removal dropping to the wrong uid, or not dropping at all
  it('drops to the worktree owner for Git on the worktree', async() => {
    await attach();
    h.setOwner(h.layout.worktreePath(BRANCH), 10_007);
    await h.worktrees.detach('job-a');
    const git = h.privilegeDrops().filter(line => line.endsWith(' env'));
    expect(git.length).toBeGreaterThan(0);
    expect(git.at(-1)).toContain('--reuid=10007');
  });
});

describe('a half-created worktree', () => {
  const uid = process.getuid!();
  const interrupted = async(owner: number) => {
    await attach();
    fs.writeFileSync(path.join(worktreeDir(), 'work.txt'), 'partial\n');
    fs.writeFileSync(path.join(adminDir(), 'locked'), 'sulla-initializing\n');
    h.setOwner(h.layout.worktreePath(BRANCH), owner);
  };

  // Story: a crash while a workspace is being set up never leaves a branch stuck
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: the next launch failing forever on the leftover of its own interrupted setup
  it.each([['root', 0], ['the workspace user', uid]])('is rebuilt when %s still owns it', async(_who, owner) => {
    await interrupted(owner as number);
    await attach();
    expect(fs.existsSync(path.join(worktreeDir(), 'work.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(worktreeDir(), 'a.txt'), 'utf8')).toBe('a\n');
    expect(fs.existsSync(path.join(adminDir(), 'locked'))).toBe(false);
  });

  // Story: no lost work: a session's own worktree is never wiped as "half created"
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (never lose work)
  // Catches: a session writing the lock reason into its worktree to get it deleted or recreated by root
  it('is left alone when a session uid owns it', async() => {
    await interrupted(10_003);
    await expect(attach()).rejects.toMatchObject({ exitCode: 73 });
    expect(fs.readFileSync(path.join(worktreeDir(), 'work.txt'), 'utf8')).toBe('partial\n');
  });

  // Story: no lost work: an unfinished, unlocked root-owned worktree is never silently taken over
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: resuming (and checking out over) a worktree Sulla cannot attribute to a session
  it('refuses an unlocked root-owned worktree', async() => {
    await attach();
    h.setOwner(h.layout.worktreePath(BRANCH), 0);
    await expect(attach()).rejects.toThrow(/Refusing/);
  });

  // Story: a failed workspace setup cleans up after itself so the next launch works
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: a setup that fails a security check leaving a registered half-built worktree behind
  it('is removed when setup fails, and the retry succeeds', async() => {
    // An existing local branch, so `worktree add` doesn't rewrite the config file under the test.
    await h.git(main, 'branch', BRANCH, `origin/${ BRANCH }`);
    const second = path.join(h.tmp, 'config-second-name');
    fs.linkSync(path.join(main, '.git', 'config'), second);
    await expect(attach()).rejects.toMatchObject({ exitCode: 73 });
    expect(fs.existsSync(worktreeDir())).toBe(false);
    expect(registered()).toBe(false);

    fs.rmSync(second);
    await attach();
    expect(registered()).toBe(true);
  });
});

describe('workspace Git settings planted by a session are ignored', () => {
  const plantHook = (name: string) => {
    const marker = path.join(h.tmp, `${ name }.ran`);
    fs.mkdirSync(path.join(main, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(main, '.git', 'hooks', name), `#!/bin/sh\ntouch "${ marker }"\n`, { mode: 0o755 });
    return marker;
  };

  // Story: one agent can never get code run as root (or as another agent) through a shared workspace
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: a repository hook firing while Sulla creates or refreshes a worktree
  it('runs no repository hook while attaching or refreshing', async() => {
    const checkout = plantHook('post-checkout');
    const transaction = plantHook('reference-transaction');
    await attach();
    await h.git(main, '-c', 'core.hooksPath=/dev/null', 'remote', 'add', 'mirror', h.origin);
    const refresher = new WorkspaceOriginRefresher(h.shell, { ensure: async() => {} } as any);
    await refresher.refresh(h.workspace);
    expect(fs.existsSync(checkout)).toBe(false);
    expect(fs.existsSync(transaction)).toBe(false);
  });

  // Story: no lost work: a user-level ignore rule can't make uncommitted files look clean and get deleted
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (never lose work)
  // Catches: detach reading a session-writable global excludes file and removing untracked work
  it('keeps untracked work even when a global excludes file would hide it', async() => {
    await attach();
    fs.mkdirSync(path.join(h.tmp, '.config', 'git'), { recursive: true });
    fs.writeFileSync(path.join(h.tmp, '.config', 'git', 'ignore'), '*\n');
    fs.writeFileSync(path.join(worktreeDir(), 'new-work.txt'), 'keep me\n');
    const [report] = await h.worktrees.detach('job-a');
    expect(report.removed).toBe(false);
    expect(report.localState.dirty).toBe(true);
    expect(fs.existsSync(path.join(worktreeDir(), 'new-work.txt'))).toBe(true);
  });
});

describe('reader attaches', () => {
  // Story: several agents can read a branch while one writes it
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (one writer, readers allowed)
  // Catches: the hardened read-only attach or its cleanup no longer working at all
  it('attaches and re-attaches read-only, then detaches only its own tree', async() => {
    await attach();
    const reader = await h.worktrees.attachReadOnly(h.workspace, 'feat/read');
    expect(fs.readFileSync(path.join(h.p(reader.path), 'a.txt'), 'utf8')).toBe('a\n');
    await h.worktrees.attachReadOnly(h.workspace, 'feat/read');
    expect(await h.worktrees.detachReadOnly(reader)).toBe(true);
    expect(fs.existsSync(h.p(reader.path))).toBe(false);
    expect(fs.existsSync(worktreeDir())).toBe(true);
  });
});

describe('Reset workspace rescue files', () => {
  // Story: rescued work from a reset is kept, and no other agent session can read it
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: rescue archives readable by sibling sessions (shared gid), or untracked files tarred as root
  it('writes them owner-only and archives untracked files as the worktree owner', async() => {
    await attach();
    fs.writeFileSync(path.join(worktreeDir(), 'a.txt'), 'edited\n');
    fs.writeFileSync(path.join(worktreeDir(), 'untracked.txt'), 'u\n');
    await h.git(worktreeDir(), 'commit', '--quiet', '--allow-empty', '-m', 'local only');
    h.setOwner(h.layout.worktreePath(BRANCH), 10_005);

    const report = await h.reset.reset('acme/widgets');

    const rescued = report.rescued.find(item => item.branch === BRANCH)!;
    for (const file of [rescued.bundlePath!, rescued.patchPath!, rescued.untrackedPath!]) {
      expect((fs.statSync(h.p(file)).mode & 0o777).toString(8), file).toBe('600');
    }
    expect(execFileSync('tar', ['-tzf', h.p(rescued.untrackedPath!)], { encoding: 'utf8' })).toContain('untracked.txt');
    expect(h.privilegeDrops().find(line => line.endsWith(' env') && line.includes('10005'))).toBeTruthy();
  });
});

describe('session directories', () => {
  const session = (job: string) => SharedWorkspaceSession.for(h.layout, job, 0);
  /** The real prepare script; `docker exec` runs here and the two extra guest roots move into the temp dir. */
  const directories = () => {
    fs.writeFileSync(path.join(h.tmp, 'bin', 'docker'), '#!/bin/sh\n[ "$1" = exec ] || exit 0\nshift\nwhile :; do case "$1" in --user|--env) shift 2;; --interactive) shift;; *) break;; esac; done\nshift\nif [ "$1 $2" = "cat /etc/passwd" ]; then echo "root:x:0:0::/root:/bin/sh"; exit 0; fi\nexec "$@"\n', { mode: 0o755 });
    const moved = (value: string) => value
      .split('/dev/shm/sulla-agent-secrets').join(path.join(h.tmp, 'secrets'))
      .split(CONTAINER_GIT_CACHE_ROOT).join(path.join(h.tmp, 'cache'))
      .split('/mnt/data/sulla/runtime/provider-transport').join(path.join(h.tmp, 'provider'));
    return new SharedWorkspaceSessionDirectories(
      { run: (args: string[]) => h.exec(args.filter((a, i) => !(i === 0 && a === 'sudo')).map(moved)) } as any,
      { identity: async() => ({ uid: process.getuid!(), gid: process.getgid!() }) },
    );
  };
  const mode = (file: string) => fs.statSync(file).mode & 0o7777;

  // Story: one agent can never use another agent's identity: every shared session is its own kernel user, stable across wakes
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: two sessions sharing a uid, a wake changing uid (locking itself out), or a home readable by siblings
  it('gives each session its own uid, private home and no group write on its worktree', async() => {
    const wt = await attach();
    const dirs = directories();
    const first = await dirs.prepare(session('job-a'), wt.path);
    const other = await h.worktrees.attach(h.workspace, 'feat/y', 'job-b');
    const second = await dirs.prepare(session('job-b'), other.path);
    const again = await dirs.prepare(session('job-a'), wt.path);

    expect(first.homeIsNew).toBe(true);
    expect(again.homeIsNew).toBe(false);
    expect(first.identity.uid).not.toBe(process.getuid!());
    expect(second.identity.uid).not.toBe(first.identity.uid);
    expect(again.identity.uid).toBe(first.identity.uid);
    expect(mode(h.p(session('job-a').homeDir)) & 0o077).toBe(0);
    expect(mode(worktreeDir()) & 0o027).toBe(0);
    expect(mode(path.join(worktreeDir(), 'a.txt')) & 0o027).toBe(0);
  });

  // Story: agents' plain `git push` publishes only their own branch, and a session can't rewrite shared Git config
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: push.default/autoSetupRemote/fetch.prune left unsafe, or config left group-writable
  it('locks the shared Git config to safe push settings', async() => {
    const wt = await attach();
    await h.git(main, 'config', 'fetch.prune', 'true');
    await directories().prepare(session('job-a'), wt.path);
    const config = path.join(main, '.git', 'config');
    const get = (key: string) => spawnSync('git', ['config', '--file', config, '--get', key], { encoding: 'utf8' }).stdout.trim();
    expect([get('push.default'), get('push.autoSetupRemote'), get('fetch.prune')]).toEqual(['current', 'false', '']);
    expect(mode(config) & 0o022).toBe(0);
    // The worktree is still usable and inspectable afterwards.
    const [report] = await h.worktrees.detach('job-a');
    expect(report.localState.condition).toBe('inspected');
  });

  // Story: one agent can never write into another agent's work
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: the root permission walk following a symlink or hard link out of the worktree and re-moding the target
  it('never changes a file reached through a symlink or hard link in the worktree', async() => {
    const wt = await attach();
    const victim = path.join(h.tmp, 'victim');
    fs.writeFileSync(victim, 'v', { mode: 0o600 });
    fs.chmodSync(victim, 0o606);
    fs.symlinkSync(victim, path.join(worktreeDir(), 'soft'));
    fs.linkSync(victim, path.join(worktreeDir(), 'hard'));
    await directories().prepare(session('job-a'), wt.path);
    expect(mode(victim)).toBe(0o606);
  });
});

describe('shared package store access', () => {
  const store = () => h.p('/opt/sulla/pkg-store');
  const prepare = (gid = process.getgid!()) => h.store.prepareSharedSessionAccess(h.workspace, gid);

  // Story: many agents share one package store without being able to poison it or touch each other's files
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922 security review)
  // Catches: sessions keeping write access to cached packages, or root re-moding a file through a hard link or symlink
  it('leaves packages group read-only and never follows links out of the store', async() => {
    fs.mkdirSync(path.join(store(), 'v6'), { recursive: true });
    const cached = path.join(store(), 'v6', 'index.js');
    fs.writeFileSync(cached, 'x');
    fs.chmodSync(cached, 0o666);
    const victims = ['hard-victim', 'soft-victim'].map(name => path.join(h.tmp, name));
    victims.forEach((file) => { fs.writeFileSync(file, 'v'); fs.chmodSync(file, 0o606) });
    fs.linkSync(victims[0], path.join(store(), 'v6', 'hard'));
    fs.symlinkSync(victims[1], path.join(store(), 'v6', 'soft'));

    await prepare();

    expect(fs.statSync(cached).mode & 0o060).toBe(0o040);
    for (const victim of victims) expect(fs.statSync(victim).mode & 0o777).toBe(0o606);
  });
});
