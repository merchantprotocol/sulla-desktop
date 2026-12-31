// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentSessionDirectory } from './AgentSessionDirectory';

/**
 * Where a shared-workspace session's commands run: the physical workspace
 * container, the session's own worktree and its per-session env (HOME,
 * provider homes, tmp, session secret dir). A sandboxed binding has none:
 * its podId is its container and the container's own workdir and env apply.
 */
export interface AgentContainerExecTarget {
  container: string;
  workdir:   string;
  /** Kernel identity for this shared-workspace session; unset for legacy bindings. */
  user?:     string;
  /** Non-secret values only (tokens stay in files); they appear on the `docker exec` command line. */
  env:       Readonly<Record<string, string>>;
}

/**
 * Builds the `docker exec` prefix for a runtime binding. Without an exec
 * target it is exactly `docker exec -i <podId>` (sandboxed, unchanged).
 * With one it adds `--user`, `--workdir <worktree>` and one `--env K=V` per session
 * variable, and targets the physical container: without them an agent-local
 * shell would run in the workspace's shared main checkout under the
 * container's HOME (S2 plan §0.6).
 */
export class AgentContainerExecArgs {
  private static readonly ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
  private static readonly CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;

  /** `['-i', ...flags, container]`, to follow `docker exec`; plus DROP_ENV for an older container that needs it. */
  dockerExecArgs(binding: { podId: string; exec?: AgentContainerExecTarget; dropSessionDirEnv?: true }): string[] {
    const exec = binding.exec;
    if (!exec) return ['-i', binding.podId, ...(binding.dropSessionDirEnv ? AgentSessionDirectory.DROP_ENV : [])];
    if (!AgentContainerExecArgs.CONTAINER.test(exec.container)) throw new Error(`Invalid exec container ${ exec.container }`);
    if (!exec.workdir.startsWith('/') || /[\0\r\n]/.test(exec.workdir)) throw new Error('Invalid exec workdir');
    if (exec.user !== undefined && !/^[1-9][0-9]{0,9}:[0-9]{1,10}$/.test(exec.user)) throw new Error('Invalid exec user');
    const env = Object.entries(exec.env).flatMap(([key, value]) => {
      if (!AgentContainerExecArgs.ENV_NAME.test(key) || typeof value !== 'string' || /[\0\r\n]/.test(value)) {
        throw new Error(`Invalid exec env ${ key }`);
      }
      return ['--env', `${ key }=${ value }`];
    });
    return ['-i', ...(exec.user ? ['--user', exec.user] : []), '--workdir', exec.workdir, ...env, exec.container];
  }
}
