// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawn } from 'child_process';

import { AgentContainerExecArgs } from '../../services/AgentContainerExecTarget';
import { currentAgentContainerRuntime } from '../../services/AgentContainerRuntimeRegistry';

import paths from '@pkg/utils/paths';

export interface CommandRunnerOptions {
  timeoutMs?:      number;
  maxOutputChars?: number;
  stdin?:          string;
  runInGuest?: boolean;
  /** Explicitly run in the Sulla runtime VM even inside a bound worker container. */
  target?: 'vm';
  /** Override the canonical `paths.sullaRuntime` (rarely needed; tests/migrations only). */
  runtimePath?:    string;
  /** Environment variables applied to host spawns only (ignored for VM/container targets). */
  env?:            NodeJS.ProcessEnv;
}

export function commandExecutionTarget(hasContainerRuntime: boolean, runInGuest = false, target?: CommandRunnerOptions['target']): 'container' | 'vm' | 'host' {
  if (target === 'vm') return 'vm';
  if (hasContainerRuntime) return 'container';
  return runInGuest ? 'vm' : 'host';
}

function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9_\-./:=@]+$/.test(value)) {
    return value;
  }
  return `'${ value.split("'").join("'\"'\"'") }'`;
}

/**
 * Resolve the sulla-runtime binary. Prefers explicit override, then the
 * canonical `paths.sullaRuntime` (SSOT — see `pkg/sulla-desktop/utils/paths.ts`).
 */
export function resolveRuntimePath(options: CommandRunnerOptions = {}): string {
  return options.runtimePath || paths.sullaRuntime;
}

function executeSpawn(
  command: string,
  args: string[],
  options: CommandRunnerOptions,
  applyEnv = false,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxOutputChars = options.maxOutputChars ?? 200_000;

  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        ...(applyEnv && options.env ? { env: options.env } : {}),
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      resolve({
        stdout:   '',
        stderr:   `Failed to spawn '${ command }': ${ errorMessage }`,
        exitCode: 127,
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        child.kill('SIGKILL');
        finished = true;
        resolve({
          stdout:   stdout.slice(0, maxOutputChars) + '\n[timeout truncated]',
          stderr:   stderr.slice(0, maxOutputChars) + `\n[timeout] Command timed out after ${ timeoutMs } ms (killed).`,
          exitCode: -1,
        });
      }
    }, timeoutMs);

    child.on('error', err => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        resolve({
          stdout:   '',
          stderr:   `Spawn error: ${ err.message }`,
          exitCode: 127,
        });
      }
    });
    child.stdin?.on('error', () => {});

    child.stdout?.on('data', chunk => {
      stdout += chunk.toString();
      if (stdout.length > maxOutputChars * 2) stdout = stdout.slice(0, maxOutputChars * 2) + '\n[truncated]';
    });

    child.stderr?.on('data', chunk => {
      stderr += chunk.toString();
      if (stderr.length > maxOutputChars * 2) stderr = stderr.slice(0, maxOutputChars * 2) + '\n[truncated]';
    });

    child.on('close', code => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);

        const out = stdout.length > maxOutputChars ? stdout.slice(0, maxOutputChars) + '\n[truncated]' : stdout;
        const err = stderr.length > maxOutputChars ? stderr.slice(0, maxOutputChars) + '\n[truncated]' : stderr;

        resolve({ stdout: out, stderr: err, exitCode: code ?? 0 });
      }
    });

    if (options.stdin) {
      child.stdin?.write(options.stdin, () => {});
      child.stdin?.end();
    } else {
      child.stdin?.end();
    }
  });
}

export async function runCommand(
  command: string,
  args: string[],
  options: CommandRunnerOptions = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const runtime = currentAgentContainerRuntime();
  const target = commandExecutionTarget(Boolean(runtime), options.runInGuest, options.target);

  // Bound agents remain container-local by default. Only an explicit VM-target
  // caller may leave that boundary; legacy runInGuest callers still resolve to
  // the container whenever a binding is active.
  if (runtime && target === 'container') {
    const rawScript = args.length === 0
      ? command
      : [command, ...args.map(arg => quoteShellArg(arg))].join(' ');
    // A shared-workspace session runs in its own worktree with its own HOME; a sandboxed binding is `-i <podId>` as before.
    const dockerArgs = ['exec', '--', 'docker', 'exec', ...new AgentContainerExecArgs().dockerExecArgs(runtime), '/bin/bash', '-lc', rawScript];

    return executeSpawn(resolveRuntimePath(options), dockerArgs, options);
  }

  if (target === 'vm') {
    const rawScript = args.length === 0
      ? command
      : [command, ...args.map(arg => quoteShellArg(arg))].join(' ');

    // Keep the guest-owned HOME. User-selected host content is reachable
    // only through Files; a failed VM lookup must never become host execution.
    const guestPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
    const script = `export PATH=${ quoteShellArg(guestPath) }; ${ rawScript }`;

    return executeSpawn(resolveRuntimePath(options), ['exec', '--', 'sh', '-lc', script], options);
  }

  // Special handling for sh/bash -c full scripts
  const finalCommand = command;
  let finalArgs = [...args];

  if (command === 'sh' && args.length >= 2 && args[0] === '-c') {
    // Join remaining args as full script (preserves pipes, &&, redirects)
    const script = args.slice(1).join(' ');
    finalArgs = ['-c', script];
  } else if (command === 'bash' || command === 'zsh') {
    // Same logic for other shells
    const script = args.join(' ');
    finalArgs = ['-c', script];
  }

  return executeSpawn(finalCommand, finalArgs, options, true);
}
