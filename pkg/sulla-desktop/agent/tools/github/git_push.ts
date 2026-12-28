// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { withGitHubBrokerRemote } from './gitBrokerTransport';
import { usesContainerVaultAuthority } from '../../../vault-broker';
import { getIntegrationService } from '../../services/IntegrationService';
import { GitToolBase } from './GitToolBase';
import type { ToolResponse } from '../base';
import { runCommand } from '../util/CommandRunner';

class GitPushNameValidator {
  static isBranchName(value: unknown): value is string {
    return typeof value === 'string'
      && value.length > 0
      && value.length <= 255
      && /^[A-Za-z0-9._/-]+$/.test(value)
      && !value.startsWith('-')
      && !value.includes('..')
      && !value.includes('//')
      && !value.endsWith('/')
      && !value.toLowerCase().endsWith('.lock');
  }

  static isRemoteName(value: unknown): value is string {
    return typeof value === 'string'
      && value.length > 0
      && /^[A-Za-z0-9._-]+$/.test(value)
      && !value.startsWith('-');
  }
}

/**
 * Git Push Tool - Push commits to a remote repository.
 * Runs inside the Sulla VM for filesystem consistency with exec tool.
 *
 * Auth: the GitHub PAT is supplied via an ephemeral credential helper reading
 * `GH_PAT` from the env — NOT embedded in the remote URL — so git's error/status
 * output (which echoes the remote URL) can never leak it. `redact()` scrubs the
 * token from anything we return, and `-c credential.helper=` resets the inherited
 * host `gh` helper (absent in the VM) to avoid its `gh: not found` noise.
 * Mirrors git_pull.ts.
 */
export class GitPushWorker extends GitToolBase {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const { absolutePath, remote = 'origin', branch, tags = false, force = false } = input;
    if (!GitPushNameValidator.isRemoteName(remote) || (branch !== undefined && !GitPushNameValidator.isBranchName(branch))) {
      return { successBoolean: false, responseString: 'Git push failed: invalid branch/remote name' };
    }
    const localAuthority = usesContainerVaultAuthority();
    if (localAuthority && !this.executionContext) {
      return { successBoolean: false, responseString: 'Git push failed: github.git requires a verified tool execution context' };
    }

    const redact = (s: string, secret?: string): string =>
      secret ? (s || '').split(secret).join('***') : (s || '');

    let token: string | undefined;
    try {
      // Get repo root
      const rootResult = await runCommand(
        `git -C "${ absolutePath }" rev-parse --show-toplevel`,
        [],
        { runInGuest: true, timeoutMs: 30_000 },
      );

      if (rootResult.exitCode !== 0) {
        return { successBoolean: false, responseString: `Git error: ${ rootResult.stderr || rootResult.stdout }` };
      }

      const repoRoot = rootResult.stdout.trim();

      // Get current branch if not specified
      let targetBranch = branch;
      if (!targetBranch) {
        const branchResult = await runCommand(
          `git -C "${ repoRoot }" rev-parse --abbrev-ref HEAD`,
          [],
          { runInGuest: true, timeoutMs: 30_000 },
        );
        targetBranch = branchResult.stdout.trim();
      }
      if (!GitPushNameValidator.isBranchName(targetBranch)) {
        return { successBoolean: false, responseString: 'Git push failed: invalid branch/remote name' };
      }

      // Fetch PAT from vault and build an authenticated (token-free-on-the-wire)
      // push target for GitHub remotes.
      let pushTarget = `"${ remote }"`;
      let authPrefix = '';
      let credFlags = '';
      if (!localAuthority) {
        const integrationService = getIntegrationService();
        const tokenValue = await integrationService.getIntegrationValue('github', 'token');
        token = tokenValue?.value;
      }

      if (token) {
        const remoteUrlResult = await runCommand(
          `git -C "${ repoRoot }" remote get-url "${ remote }"`,
          [],
          { runInGuest: true, timeoutMs: 10_000 },
        );
        const rawUrl = remoteUrlResult.stdout.trim();

        if (rawUrl.includes('github.com')) {
          let httpsUrl = rawUrl;
          if (httpsUrl.startsWith('git@github.com:')) {
            httpsUrl = `https://github.com/${ httpsUrl.slice('git@github.com:'.length) }`;
          }
          // NOTE: no token in the URL — see class docstring.
          pushTarget = `"${ httpsUrl }"`;

          const helper =
            `'!f(){ test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$GH_PAT"; }; f'`;
          credFlags = `-c credential.helper= -c credential.helper=${ helper } `;
          authPrefix = `GH_PAT='${ token }' GIT_TERMINAL_PROMPT=0 `;
        }
      }

      let forceFlag = force ? ' --force-with-lease' : '';
      if (force && localAuthority && !tags) {
        // Broker pushes use an ephemeral URL rather than the named remote, so
        // bare --force-with-lease cannot associate the destination with
        // refs/remotes/<remote>/<branch> and rejects every existing branch as
        // stale. Pin the lease explicitly to the ref refreshed by git_fetch.
        const leaseResult = await runCommand(
          `git -C "${ repoRoot }" rev-parse --verify "refs/remotes/${ remote }/${ targetBranch }"`,
          [],
          { runInGuest: true, timeoutMs: 10_000 },
        );
        if (leaseResult.exitCode !== 0) {
          return {
            successBoolean: false,
            responseString: `Git push failed: force push requires a fetched ${ remote }/${ targetBranch } ref`,
          };
        }
        forceFlag = ` --force-with-lease="refs/heads/${ targetBranch }:${ leaseResult.stdout.trim() }"`;
      }
      const cmd = tags
        ? `${ authPrefix }git ${ credFlags }-C "${ repoRoot }" push ${ pushTarget } --tags${ forceFlag }`
        : `${ authPrefix }git ${ credFlags }-C "${ repoRoot }" push ${ pushTarget } "${ targetBranch }"${ forceFlag }`;
      const result = localAuthority
        ? await (async() => {
          const remoteUrl = await runCommand(`git -C "${ repoRoot }" remote get-url "${ remote }"`, [], { runInGuest: true, timeoutMs: 10_000 });
          if (remoteUrl.exitCode !== 0) return remoteUrl;
          return withGitHubBrokerRemote(this.executionContext, remoteUrl.stdout.trim(), (proxyUrl) => {
            const brokerCommand = tags
              ? `git -C "${ repoRoot }" push "${ proxyUrl }" --tags${ forceFlag }`
              : `git -C "${ repoRoot }" push "${ proxyUrl }" "${ targetBranch }"${ forceFlag }`;
            return runCommand(brokerCommand, [], { runInGuest: true, timeoutMs: 120_000 });
          });
        })()
        : await runCommand(cmd, [], { runInGuest: true, timeoutMs: 120_000 });

      // Verify the target ref rather than trusting a transport exit code: a
      // broker can fail after the remote accepted the push, or report success
      // without updating it.
      if (!tags) {
        const expectedRef = branch ? `refs/heads/${ targetBranch }^{commit}` : 'HEAD';
        const localHead = await runCommand(`git -C "${ repoRoot }" rev-parse --verify "${ expectedRef }"`, [], { runInGuest: true, timeoutMs: 10_000 });
        const remoteUrl = await runCommand(`git -C "${ repoRoot }" remote get-url "${ remote }"`, [], { runInGuest: true, timeoutMs: 10_000 });
        let remoteHead = { stdout: '', stderr: '', exitCode: 1 };
        if (remoteUrl.exitCode === 0) {
          const verify = (proxyUrl: string) => runCommand(`git -C "${ repoRoot }" ls-remote "${ proxyUrl }" "refs/heads/${ targetBranch }"`, [], { runInGuest: true, timeoutMs: 30_000 });
          remoteHead = localAuthority
            ? await withGitHubBrokerRemote(this.executionContext, remoteUrl.stdout.trim(), verify)
            : await runCommand(`${ authPrefix }git ${ credFlags }-C "${ repoRoot }" ls-remote ${ pushTarget } "refs/heads/${ targetBranch }"`, [], { runInGuest: true, timeoutMs: 30_000 });
        }
        const expectedHead = localHead.stdout.trim();
        const actualHead = remoteHead.exitCode === 0 ? remoteHead.stdout.trim().split(/\s+/)[0] : '';
        if (localHead.exitCode === 0 && remoteHead.exitCode === 0 && actualHead === expectedHead) {
          // Pushing to an ephemeral URL leaves refs/remotes/<remote>/<branch> stale, so the
          // checkout still looks unpushed to git (and to the completed-task workspace sweep).
          // Record the verified remote head exactly as a named-remote push would. Best effort.
          await runCommand(`git -C "${ repoRoot }" update-ref "refs/remotes/${ remote }/${ targetBranch }" "${ expectedHead }"`, [], { runInGuest: true, timeoutMs: 10_000 }).catch(() => undefined);
          const note = result.exitCode === 0 ? `Pushed to ${ remote }/${ targetBranch }` : `Push reported an error, but ${ remote }/${ targetBranch } now points to local HEAD ${ expectedHead }`;
          return { successBoolean: true, responseString: redact(`${ note }.`, token) };
        }
        const failure = result.stderr || result.stdout || 'remote ref did not match local HEAD';
        return { successBoolean: false, responseString: redact(`Git push failed: ${ failure } (remote ref did not match local HEAD)`, token) };
      }

      if (result.exitCode !== 0) {
        return { successBoolean: false, responseString: redact(`Git push failed: ${ result.stderr || result.stdout }`, token) };
      }

      return {
        successBoolean: true,
        responseString: redact(result.stderr.trim() || result.stdout.trim() || `Pushed to ${ remote }/${ targetBranch }`, token),
      };
    } catch (error: any) {
      return { successBoolean: false, responseString: redact(`Git push failed: ${ error.message }`, token) };
    }
  }
}
