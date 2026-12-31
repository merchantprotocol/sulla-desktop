// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawn } from 'child_process';
import { randomUUID } from 'node:crypto';

import { AgentContainerExecArgs } from '../../services/AgentContainerExecTarget';
import { agentContainerRuntimeRegistry, currentAgentContainerRuntime } from '../../services/AgentContainerRuntimeRegistry';
import { AgentContainerClaudeCliShim } from '../../services/AgentContainerClaudeCliShim';

import paths from '@pkg/utils/paths';

export interface CommandRunnerOptions {
  timeoutMs?:      number;
  maxOutputChars?: number;
  stdin?:          string;
  runInGuest?: boolean;
  /** Refuse the implicit host fallback; an explicit VM target remains allowed. */
  containerOnly?: boolean;
  /** Track the in-container process group so abort/timeout can kill it, not just docker exec. */
  terminateContainerCommandOnAbort?: boolean;
  /** Track the guest process group so abort/timeout can kill it, not just `sulla-runtime exec`. */
  terminateVmCommandOnAbort?: boolean;
  /** Abort an in-flight process, e.g. after a caller-owned inactivity watchdog fires. */
  signal?: AbortSignal;
  /** Observe all output chunks without changing the captured output. */
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  /** Working directory inside the selected guest/container or host process. */
  cwd?: string;
  /** Treat command as one executable path, not caller-supplied shell text. */
  commandIsExecutable?: boolean;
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
  onTerminate?: () => Promise<void>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxOutputChars = options.maxOutputChars ?? 200_000;

  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        ...(applyEnv && options.cwd ? { cwd: options.cwd } : {}),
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
    let terminating = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { stdout: string; stderr: string; exitCode: number }) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      resolve(result);
    };
    const terminate = (stderrSuffix: string, stdoutSuffix = '') => {
      if (finished || terminating) return;
      terminating = true;
      void (async() => {
        try { await onTerminate?.() } catch { /* The local process still needs to be stopped if remote cleanup fails. */ }
        if (finished) return;
        child.kill('SIGKILL');
        finish({
          stdout: stdout.slice(0, maxOutputChars) + (stdout.length > maxOutputChars ? '\n[truncated]' : '') + stdoutSuffix,
          stderr: stderr.slice(0, maxOutputChars) + stderrSuffix,
          exitCode: -1,
        });
      })();
    };
    const abort = () => terminate('\n[aborted]');

    if (options.signal?.aborted) {
      abort();
      return;
    }
    options.signal?.addEventListener('abort', abort, { once: true });

    timer = setTimeout(() => {
      terminate(`\n[timeout] Command timed out after ${ timeoutMs } ms (killed).`, '\n[timeout truncated]');
    }, timeoutMs);

    child.on('error', err => {
      if (!finished && !terminating) {
        finish({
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
      try { options.onOutput?.('stdout', chunk.toString()); } catch { /* Output observers cannot break command execution. */ }
    });

    child.stderr?.on('data', chunk => {
      stderr += chunk.toString();
      if (stderr.length > maxOutputChars * 2) stderr = stderr.slice(0, maxOutputChars * 2) + '\n[truncated]';
      try { options.onOutput?.('stderr', chunk.toString()); } catch { /* Output observers cannot break command execution. */ }
    });

    child.on('close', code => {
      if (!finished && !terminating) {
        const out = stdout.length > maxOutputChars ? stdout.slice(0, maxOutputChars) + '\n[truncated]' : stdout;
        const err = stderr.length > maxOutputChars ? stderr.slice(0, maxOutputChars) + '\n[truncated]' : stderr;

        finish({ stdout: out, stderr: err, exitCode: code ?? 0 });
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

  if (options.containerOnly && target === 'host') {
    return { stdout: '', stderr: 'video tools run only inside an agent container', exitCode: 125 };
  }

  // Bound agents remain container-local by default. Only an explicit VM-target
  // caller may leave that boundary; legacy runInGuest callers still resolve to
  // the container whenever a binding is active.
  if (runtime && target === 'container') {
    const commandWord = options.commandIsExecutable ? quoteShellArg(command) : command;
    const rawScript = args.length === 0
      ? commandWord
      : [commandWord, ...args.map(arg => quoteShellArg(arg))].join(' ');
    const secretMountPath = runtime.exec?.env.SULLA_AGENT_SESSION_DIR ?? AgentContainerClaudeCliShim.SESSION_MOUNT_PATH;
    const bridgeEndpoint = agentContainerRuntimeRegistry.providerBridgeEndpoint(runtime);
    const shellEnvironment = [
      `export PATH=${ quoteShellArg(secretMountPath) }:"$PATH"`,
      ...(bridgeEndpoint ? [`export ${ AgentContainerClaudeCliShim.BRIDGE_URL_ENV }=${ quoteShellArg(bridgeEndpoint) }`] : []),
    ].join('; ');
    // A shared-workspace session runs in its own worktree with its own HOME; a sandboxed binding is `-i <podId>` as before.
    const commandScript = options.cwd ? `cd -- ${ quoteShellArg(options.cwd) } && ${ rawScript }` : rawScript;
    const script = `${ shellEnvironment }; ${ commandScript }`;
    let onTerminate: (() => Promise<void>) | undefined;
    let containerScript = script;
    if (options.terminateContainerCommandOnAbort) {
      const pidFile = `/tmp/sulla-media-process-${ randomUUID() }.pid`;
      const processScript = `printf '%s\\n' "$$" > ${ quoteShellArg(pidFile) }; exec /bin/bash --noprofile --norc -c ${ quoteShellArg(script) }`;
      // `<&0` keeps the caller's stdin: bash otherwise points background jobs at /dev/null.
      containerScript = `setsid /bin/bash --noprofile --norc -c ${ quoteShellArg(processScript) } <&0 & worker=$!; status=0; wait "$worker" || status=$?; rm -f ${ quoteShellArg(pidFile) }; exit "$status"`;
      const killScript = [
        `for attempt in 1 2 3 4 5 6 7 8 9 10; do if [ -r ${ quoteShellArg(pidFile) } ]; then break; fi; sleep 0.2; done`,
        `if [ -r ${ quoteShellArg(pidFile) } ]; then pid=$(cat ${ quoteShellArg(pidFile) }); case "$pid" in ''|*[!0-9]*) exit 0;; esac; if [ "$pid" -gt 1 ]; then kill -TERM -- "-$pid" 2>/dev/null || true; sleep 1; kill -KILL -- "-$pid" 2>/dev/null || true; fi; fi`,
      ].join('; ');
      const terminateArgs = ['exec', '--', 'docker', 'exec', ...new AgentContainerExecArgs().dockerExecArgs(runtime), '/bin/bash', '--noprofile', '--norc', '-c', killScript];
      onTerminate = async() => {
        await executeSpawn(resolveRuntimePath(options), terminateArgs, { timeoutMs: 5_000, maxOutputChars: 1_000 });
      };
    }
    const dockerArgs = ['exec', '--', 'docker', 'exec', ...new AgentContainerExecArgs().dockerExecArgs(runtime), '/bin/bash', '-lc', containerScript];
    return executeSpawn(resolveRuntimePath(options), dockerArgs, options, false, onTerminate);
  }

  if (target === 'vm') {
    const commandWord = options.commandIsExecutable ? quoteShellArg(command) : command;
    const rawScript = args.length === 0
      ? commandWord
      : [commandWord, ...args.map(arg => quoteShellArg(arg))].join(' ');

    // Keep the guest-owned HOME. User-selected host content is reachable
    // only through Files; a failed VM lookup must never become host execution.
    const guestPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
    const workingDirectory = options.cwd ? `cd -- ${ quoteShellArg(options.cwd) } && ` : '';
    const commandScript = `export PATH=${ quoteShellArg(guestPath) }; ${ workingDirectory }${ rawScript }`;
    let script = commandScript;
    let onTerminate: (() => Promise<void>) | undefined;
    if (options.terminateVmCommandOnAbort) {
      const pidFile = `/tmp/sulla-media-process-${ randomUUID() }.pid`;
      const processScript = `printf '%s\\n' "$$" > ${ quoteShellArg(pidFile) }; exec /bin/bash --noprofile --norc -c ${ quoteShellArg(commandScript) }`;
      script = `export PATH=${ quoteShellArg(guestPath) }; setsid /bin/bash --noprofile --norc -c ${ quoteShellArg(processScript) } <&0 & worker=$!; status=0; wait "$worker" || status=$?; rm -f ${ quoteShellArg(pidFile) }; exit "$status"`;
      const killScript = [
        `for attempt in 1 2 3 4 5 6 7 8 9 10; do if [ -r ${ quoteShellArg(pidFile) } ]; then break; fi; sleep 0.2; done`,
        `if [ -r ${ quoteShellArg(pidFile) } ]; then pid=$(cat ${ quoteShellArg(pidFile) }); case "$pid" in ''|*[!0-9]*) exit 0;; esac; if [ "$pid" -gt 1 ]; then kill -TERM -- "-$pid" 2>/dev/null || true; sleep 1; kill -KILL -- "-$pid" 2>/dev/null || true; fi; fi`,
      ].join('; ');
      onTerminate = async() => {
        await executeSpawn(resolveRuntimePath(options), ['exec', '--', 'sh', '-lc', `export PATH=${ quoteShellArg(guestPath) }; ${ killScript }`], { timeoutMs: 5_000, maxOutputChars: 1_000 });
      };
    }
    return executeSpawn(resolveRuntimePath(options), ['exec', '--', 'sh', '-lc', script], options, false, onTerminate);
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
