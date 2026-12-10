// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { withGitHubBrokerRemote } from './gitBrokerTransport';
import { GitTraceSummary } from './gitTraceSummary';
import { currentAgentContainerRuntime } from '../../services/AgentContainerRuntimeRegistry';
import { GitMirrorCache, type GitMirrorCachePort } from '../../services/gitCache/GitMirrorCache';
import { CONTAINER_GIT_CACHE_ROOT, VM_GIT_CACHE_ROOT } from '../../services/gitCache/GitCachePaths';
import { usesContainerVaultAuthority } from '../../../vault-broker';
import { getIntegrationService } from '../../services/IntegrationService';
import { GitToolBase } from './GitToolBase';
import type { ToolResponse } from '../base';
import { runCommand } from '../util/CommandRunner';
import Logging from '@pkg/utils/logging';

function quote(value: string): string {
  return `'${ value.replace(/'/g, `'"'"'`) }'`;
}

export interface GitCloneWorkerDependencies {
  runCommand?: typeof runCommand;
  mirrorCache?: GitMirrorCachePort;
  isContainerBound?: () => boolean;
  usesVaultAuthority?: () => boolean;
  getIntegrationToken?: () => Promise<string | undefined>;
  withBrokerRemote?: typeof withGitHubBrokerRemote;
  warn?: (message: string) => void;
}

/** Clone a GitHub repository without persisting credentials in its remote. */
export class GitCloneWorker extends GitToolBase {
  name = '';
  description = '';

  private readonly commandRunner: typeof runCommand;
  private readonly mirrorCache: GitMirrorCachePort;
  private readonly containerBound: () => boolean;
  private readonly vaultAuthority: () => boolean;
  private readonly integrationToken: () => Promise<string | undefined>;
  private readonly brokerRemote: typeof withGitHubBrokerRemote;
  private readonly warn: (message: string) => void;

  constructor(dependencies: GitCloneWorkerDependencies = {}) {
    super();
    this.commandRunner = dependencies.runCommand ?? runCommand;
    this.mirrorCache = dependencies.mirrorCache ?? new GitMirrorCache();
    this.containerBound = dependencies.isContainerBound ?? (() => Boolean(currentAgentContainerRuntime()));
    this.vaultAuthority = dependencies.usesVaultAuthority ?? usesContainerVaultAuthority;
    this.integrationToken = dependencies.getIntegrationToken ?? (async() => (await getIntegrationService().getIntegrationValue('github', 'token'))?.value);
    this.brokerRemote = dependencies.withBrokerRemote ?? withGitHubBrokerRemote;
    this.warn = dependencies.warn ?? (message => Logging.background.warn(message));
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const owner = typeof input.owner === 'string' ? input.owner.trim() : '';
    const repo = typeof input.repo === 'string' ? input.repo.trim() : '';
    const absolutePath = typeof input.absolutePath === 'string' ? input.absolutePath.trim() : '';
    const branch = typeof input.branch === 'string' ? input.branch.trim() : '';
    const depth = input.depth;
    const filter = input.filter;
    const trace = input.trace === true;
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      return { successBoolean: false, responseString: 'owner and repo must be valid GitHub path components.' };
    }
    if (!absolutePath.startsWith('/')) return { successBoolean: false, responseString: 'absolutePath must be an absolute path.' };
    if (input.depth !== undefined && (!Number.isInteger(depth) || depth < 1)) {
      return { successBoolean: false, responseString: 'depth must be a positive integer.' };
    }
    if (filter !== undefined && filter !== 'blob:none') {
      return { successBoolean: false, responseString: 'filter must be blob:none when provided.' };
    }
    const repository = repo.replace(/\.git$/i, '');
    if (!repository || repository === '.' || repository === '..') {
      return { successBoolean: false, responseString: 'repo must be a valid GitHub path component.' };
    }
    const remoteUrl = `https://github.com/${ owner }/${ repository }.git`;
    let token: string | undefined;
    let brokerUrl: string | undefined;
    let cacheStatus = 'cache ensure failed';
    let referencePath: string | undefined;
    let cacheUsed = false;
    const traceSuffix = (stderr: string) => trace ? `\nGit HTTP trace (redacted):\n${ GitTraceSummary.redact(stderr, brokerUrl) || '(no HTTP trace lines captured)' }` : '';
    const redact = (text: string) => {
      const withoutToken = token ? text.split(token).join('[credential redacted]') : text;
      return GitTraceSummary.redactCredentials(withoutToken, brokerUrl);
    };

    try {
      try {
        await this.mirrorCache.ensure(owner, repository, this.executionContext);
        const cacheRoot = this.containerBound() ? CONTAINER_GIT_CACHE_ROOT : VM_GIT_CACHE_ROOT;
        referencePath = `${ cacheRoot }/${ owner }/${ repository }.git`;
        const probe = await this.commandRunner(
          `test -d ${ quote(referencePath) } && test -f ${ quote(`${ referencePath }/config`) }`,
          [],
          { runInGuest: true, timeoutMs: 10_000 },
        );
        cacheUsed = probe.exitCode === 0;
        cacheStatus = cacheUsed ? 'used' : 'path not visible to clone runtime';
      } catch (error) {
        referencePath = undefined;
        cacheStatus = 'ensure failed';
        const reason = error instanceof Error ? error.message : String(error);
        this.warn(`[GitCloneWorker] Git mirror unavailable for ${ owner }/${ repository }; continuing without cache: ${ GitTraceSummary.redactCredentials(reason).slice(0, 500) }`);
      }

      const localAuthority = this.vaultAuthority();
      if (localAuthority) {
        const result = await this.brokerRemote(this.executionContext, remoteUrl, proxyUrl => {
          brokerUrl = proxyUrl;
          return this.commandRunner(
            this.brokerInputCommand(this.cloneCommand(remoteUrl, absolutePath, { branch, depth, filter, trace, referencePath }), remoteUrl),
            [],
            { runInGuest: true, timeoutMs: 1_800_000, stdin: proxyUrl },
          );
        });
        return await this.finishClone(result, owner, repo, absolutePath, remoteUrl, cacheStatus, cacheUsed, traceSuffix, redact);
      }

      token = await this.integrationToken();
      const command = this.cloneCommand(remoteUrl, absolutePath, { branch, depth, filter, trace, referencePath, credentialHelper: Boolean(token) });
      const result = token
        ? await this.commandRunner(this.tokenInputCommand(command), [], { runInGuest: true, timeoutMs: 1_800_000, stdin: token })
        : await this.commandRunner(command, [], { runInGuest: true, timeoutMs: 1_800_000 });
      return await this.finishClone(result, owner, repo, absolutePath, remoteUrl, cacheStatus, cacheUsed, traceSuffix, redact);
    } catch (error) {
      const message = redact(`Git clone failed: ${(error as Error).message}${ traceSuffix('') }`);
      return { successBoolean: false, responseString: message };
    }
  }

  private cloneCommand(
    remoteUrl: string,
    absolutePath: string,
    options: { branch: string; depth: number; filter: string; trace: boolean; referencePath?: string; credentialHelper?: boolean },
  ): string {
    const traceEnv = options.trace ? 'GIT_TRACE_CURL=1 GIT_CURL_VERBOSE=1 ' : '';
    const credentialHelper = options.credentialHelper
      ? ` -c credential.helper= -c credential.helper=${ quote('!f() { test "$1" = get && { printf "username=x-access-token\\npassword="; cat "$SULLA_GIT_TOKEN_FILE"; printf "\\n"; }; }; f') }`
      : '';
    const branch = options.branch ? ` --branch ${ quote(options.branch) }` : '';
    const depth = options.depth ? ` --depth ${ options.depth }` : '';
    const filter = options.filter ? ' --filter=blob:none' : '';
    // Shallow/partial fetches remain compatible with an alternate object store;
    // Git asks the origin only for objects absent from the shared mirror.
    const reference = options.referencePath ? ` --reference-if-able ${ quote(options.referencePath) }` : '';
    return `${ traceEnv }GIT_TERMINAL_PROMPT=0 git${ credentialHelper } clone${ branch }${ depth }${ filter }${ reference } ${ quote(remoteUrl) } ${ quote(absolutePath) }`;
  }

  private tokenInputCommand(command: string): string {
    return [
      'set -eu',
      'umask 077',
      'auth_dir="$(mktemp -d /dev/shm/sulla-git-clone-auth.XXXXXXXX)"',
      'trap \'rm -rf -- "$auth_dir"\' EXIT',
      'export SULLA_GIT_TOKEN_FILE="$auth_dir/token"',
      'cat > "$SULLA_GIT_TOKEN_FILE"',
      'chmod 600 "$SULLA_GIT_TOKEN_FILE"',
      command,
    ].join('\n');
  }

  private brokerInputCommand(command: string, remoteUrl: string): string {
    return [
      'set -eu',
      'umask 077',
      'auth_dir="$(mktemp -d /dev/shm/sulla-git-clone-broker.XXXXXXXX)"',
      'trap \'rm -rf -- "$auth_dir"\' EXIT',
      'proxy_file="$auth_dir/proxy"',
      'cat > "$proxy_file"',
      'chmod 600 "$proxy_file"',
      'proxy_url="$(cat "$proxy_file")"',
      'case "$proxy_url" in http://host.sulla.internal:[0-9]*/*) ;; *) printf "Invalid broker URL\\n" >&2; exit 1;; esac',
      'export GIT_CONFIG_COUNT=1',
      'export GIT_CONFIG_KEY_0="url.${proxy_url}.insteadOf"',
      `export GIT_CONFIG_VALUE_0=${ quote(remoteUrl) }`,
      command,
    ].join('\n');
  }

  private async finishClone(
    result: { exitCode: number; stdout: string; stderr: string },
    owner: string,
    repo: string,
    absolutePath: string,
    remoteUrl: string,
    cacheStatus: string,
    cacheUsed: boolean,
    traceSuffix: (stderr: string) => string,
    redact: (text: string) => string,
  ): Promise<ToolResponse> {
    const reset = await this.commandRunner(`git -C ${ quote(absolutePath) } remote set-url origin ${ quote(remoteUrl) }`, [], { runInGuest: true, timeoutMs: 10_000 });
    if (reset.exitCode !== 0) {
      await this.commandRunner(`git -C ${ quote(absolutePath) } remote remove origin`, [], { runInGuest: true, timeoutMs: 10_000 });
      if (result.exitCode !== 0) return { successBoolean: false, responseString: redact(`Git clone failed: ${ result.stderr || result.stdout }${ traceSuffix(result.stderr) }`) };
      return { successBoolean: false, responseString: redact(`The token-free origin could not be set: ${ reset.stderr || reset.stdout }`) };
    }
    if (result.exitCode !== 0) return { successBoolean: false, responseString: redact(`Git clone failed: ${ result.stderr || result.stdout }${ traceSuffix(result.stderr) }`) };
    const cacheMessage = cacheUsed ? 'Git cache used' : `Git cache not used (${ cacheStatus })`;
    return { successBoolean: true, responseString: `Cloned ${ owner }/${ repo } to ${ absolutePath }. ${ cacheMessage }.` };
  }
}
