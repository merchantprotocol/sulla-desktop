// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentWorkspaceSaveGitScript } from './AgentWorkspaceSaveGitScript';
import { CONTAINER_GIT_CACHE_ROOT, VM_GIT_CACHE_ROOT } from '../../agent/services/gitCache/GitCachePaths';

/** Runs a VM program (argv) with stdin and a deadline; resolves stdout, rejects on a non-zero exit. */
export interface AgentWorkspaceSaveShellPort {
  run(args: string[], stdin: string, timeoutMs: number): Promise<string>;
}

/**
 * The only push target the saver accepts: a github.com repo, normalized to
 * `https://github.com/<owner>/<repo>.git`. Anything else is unpushable, so
 * the GitHub token is never offered to it (review MUST-FIX 2).
 */
export class GitHubRemoteUrl {
  private static readonly NAME = '[A-Za-z0-9_.-]+';
  private static readonly HTTPS = new RegExp(`^https://(?:[^@/]+@)?github\\.com/(${ GitHubRemoteUrl.NAME })/(${ GitHubRemoteUrl.NAME }?)(?:\\.git)?/?$`);
  private static readonly SCP = new RegExp(`^git@github\\.com:(${ GitHubRemoteUrl.NAME })/(${ GitHubRemoteUrl.NAME }?)(?:\\.git)?/?$`);

  /** The normalized https URL, or undefined when the remote is not github.com. */
  normalize(raw: string): string | undefined {
    const match = GitHubRemoteUrl.HTTPS.exec(raw.trim()) ?? GitHubRemoteUrl.SCP.exec(raw.trim());
    if (!match) return undefined;
    const [, owner, repo] = match;
    if ([owner, repo].some(part => !part || part === '.' || part === '..')) return undefined;

    return `https://github.com/${ owner }/${ repo.replace(/\.git$/, '') }.git`;
  }
}

/** What a sandbox needs to know about the stopped container and the repo. */
export interface AgentWorkspaceSandboxRepo {
  /** Overlay UpperDir in the VM. */
  upperDir: string;
  /** Image the agent container was created from (it has git). */
  image: string;
  /** Repo path inside the container (e.g. `/workspace/app`). */
  containerPath: string;
  /** uid:gid that owns the repo's .git. */
  owner: string;
}

/**
 * Throwaway `docker run --rm` containers that run git against an agent's
 * checkout without the VM ever running git on it as root (review MUST-FIX 1).
 * Every sandbox: cap-drop ALL, no-new-privileges, the .git owner's uid, the
 * agent's own image, only the UpperDir and read-only git mirror cache mounted,
 * no token unless it is the push.
 */
export class AgentWorkspaceSaveSandbox {
  static readonly UPPER_MOUNT = '/upper';
  static readonly STAGE_MOUNT = '/stage';
  private static readonly OWNER = /^\d{1,10}:\d{1,10}$/;
  private static readonly IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
  private sequence = 0;

  constructor(
    private readonly shell: AgentWorkspaceSaveShellPort,
    private readonly timeoutMs: number,
    private readonly namePrefix: string,
  ) {}

  /** Step A: no network, no token, upper read-write so the WIP ref can be stored. */
  commit(repo: AgentWorkspaceSandboxRepo, wipRef: string, message: string, staleLockMinutes: number, untrackedCapBytes: number): Promise<string> {
    return this.run('commit', repo, { network: 'none', upperReadOnly: false }, AgentWorkspaceSaveGitScript.COMMIT,
      [wipRef, message, String(staleLockMinutes), String(untrackedCapBytes)], '');
  }

  /** Step B: the only sandbox with a network and the token (stdin only). */
  push(repo: AgentWorkspaceSandboxRepo, args: { wipRef: string; sha: string; url: string; branch: string; originalBranch: string; clean: boolean }, token: string): Promise<string> {
    return this.run('push', repo, { network: 'default', upperReadOnly: true, stdin: true }, AgentWorkspaceSaveGitScript.PUSH,
      [args.wipRef, args.sha, args.url, args.branch, args.originalBranch, args.clean ? '1' : '0'], `${ token }\n`);
  }

  /** Step C: no network, no token; writes one bundle into its own staging dir. */
  bundle(repo: AgentWorkspaceSandboxRepo, stagingDir: string, slug: string, wipRef: string, maxBytes: number, branch: string): Promise<string> {
    return this.run('bundle', repo, { network: 'none', upperReadOnly: true, stage: stagingDir }, AgentWorkspaceSaveGitScript.BUNDLE,
      [wipRef, `${ AgentWorkspaceSaveSandbox.STAGE_MOUNT }/${ slug }.bundle`, String(maxBytes), branch], '');
  }

  /** The exact docker argv; public so specs can assert the isolation flags. */
  argv(
    step: string,
    repo: AgentWorkspaceSandboxRepo,
    options: { network: 'none' | 'default'; upperReadOnly: boolean; stdin?: boolean; stage?: string },
    script: string,
    args: string[],
    name: string,
    gitCacheAvailable = true,
  ): string[] {
    if (!AgentWorkspaceSaveSandbox.OWNER.test(repo.owner)) throw new Error(`refusing sandbox owner ${ repo.owner }`);
    if (!AgentWorkspaceSaveSandbox.IMAGE.test(repo.image)) throw new Error('the container has no usable image');

    return [
      'docker', 'run', '--rm', ...(options.stdin ? ['-i'] : []),
      '--name', name,
      '--network', options.network === 'none' ? 'none' : 'bridge',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--user', repo.owner,
      '--pids-limit', '512',
      '--log-driver', 'none',
      '--entrypoint', 'sh',
      '--mount', `type=bind,src=${ repo.upperDir },dst=${ AgentWorkspaceSaveSandbox.UPPER_MOUNT }${ options.upperReadOnly ? ',readonly' : '' }`,
      ...(gitCacheAvailable ? ['--mount', `type=bind,src=${ VM_GIT_CACHE_ROOT },dst=${ CONTAINER_GIT_CACHE_ROOT },readonly`] : []),
      ...(options.stage ? ['--mount', `type=bind,src=${ options.stage },dst=${ AgentWorkspaceSaveSandbox.STAGE_MOUNT }`] : []),
      repo.image,
      '-c', script, `sulla-workspace-${ step }`,
      `${ AgentWorkspaceSaveSandbox.UPPER_MOUNT }${ repo.containerPath === '/' ? '' : repo.containerPath }`,
      ...args,
    ];
  }

  private async run(
    step: string,
    repo: AgentWorkspaceSandboxRepo,
    options: { network: 'none' | 'default'; upperReadOnly: boolean; stdin?: boolean; stage?: string },
    script: string,
    args: string[],
    stdin: string,
  ): Promise<string> {
    const name = `${ this.namePrefix }-${ step }-${ ++this.sequence }`;
    const argv = this.argv(step, repo, options, script, args, name, await this.gitCacheAvailable());
    try {
      return await this.shell.run(argv, stdin, this.timeoutMs);
    } catch (error) {
      // A timed-out CLI does not stop the container; make sure nothing keeps running.
      await this.shell.run(['docker', 'rm', '-f', name], '', 30_000).catch(() => undefined);
      throw error;
    }
  }

  /** Docker rejects a bind mount whose VM-side source is absent; omit it for old runtimes without the cache. */
  private async gitCacheAvailable(): Promise<boolean> {
    try {
      await this.shell.run(['sh', '-c', 'test -d "$1"', 'sulla-save-git-cache-check', VM_GIT_CACHE_ROOT], '', Math.min(this.timeoutMs, 5_000));
      return true;
    } catch {
      return false;
    }
  }
}
