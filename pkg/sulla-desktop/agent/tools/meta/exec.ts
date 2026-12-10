// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { currentAgentContainerRuntime } from '../../services/AgentContainerRuntimeRegistry';
import { commandExecutionTarget, runCommand } from '../util/CommandRunner';
import { normalizeTimeoutMs } from '../util/timeoutUnits';
import { ExecVmAuditLogger, type ExecVmAuditPort } from './ExecVmAuditLogger';
import { VmCodeWorkGuard, type VmCodeWorkGuardPort, type VmCodeWorkVerdict } from './vmCodeWorkGuard/VmCodeWorkGuard';
import type { BaseThreadState } from '../../nodes/Graph';

export interface ExecCliSession {
  id: string;
  prepareCliLease?: () => Promise<void>;
  revoke: () => void;
}

export interface ExecCliSessionRegistrar {
  register(state: BaseThreadState, ttlMs: number): Promise<ExecCliSession | undefined>;
}

/** Adapts the existing MCP session host into the exec worker's CLI identity port. */
export class McpExecCliSessionRegistrar implements ExecCliSessionRegistrar {
  async register(state: BaseThreadState, ttlMs: number): Promise<ExecCliSession | undefined> {
    const { getMCPServerHost } = await import('@pkg/main/MCPServerHost');
    const host = getMCPServerHost();
    return host.running ? host.registerSession(state, ttlMs) : undefined;
  }
}

/** Where an exec call will actually run. */
export interface ExecTargetResolver {
  resolve(target: 'vm' | undefined): 'container' | 'vm' | 'host';
}

/** Mirrors runCommand's own placement: explicit VM, else the bound container, else the guest VM. */
export class RuntimeExecTargetResolver implements ExecTargetResolver {
  resolve(target: 'vm' | undefined): 'container' | 'vm' | 'host' {
    return commandExecutionTarget(Boolean(currentAgentContainerRuntime()), true, target);
  }
}

/**
 * Exec Tool - Worker class for execution
 *
 * Bound worker agents run inside their own container by default. Use target
 * `vm` only when a task truly needs the Sulla runtime VM; unbound calls retain
 * their existing guest-shell behavior.
 */
export class ExecWorker extends BaseTool {
  name = '';
  description = '';

  schemaDef = {
    command:     { type: 'string' as const, optional: true, description: 'The exact shell command to run' },
    cmd:         { type: 'string' as const, optional: true, description: 'Alias for command' },
    description: { type: 'string' as const, optional: true, description: 'A short description of what this command does (e.g. "Install dependencies", "Check disk usage"). Displayed to the user.' },
    cwd:         { type: 'string' as const, optional: true, description: 'Working directory in the caller\'s environment to run the command in' },
    timeout:     { type: 'number' as const, optional: true, description: 'Timeout in milliseconds (default 120000). Use higher values for long-running installs.' },
    stdin:       { type: 'string' as const, optional: true, description: 'Optional stdin data to pipe into the command' },
    target:      { type: 'enum' as const, optional: true, enum: ['vm'], description: 'Set to "vm" only when a task truly needs the Sulla runtime VM; default worker-agent exec stays in its own container' },
  };

  constructor(
    private readonly commandRunner: () => typeof runCommand = () => runCommand,
    private readonly auditLogger: ExecVmAuditPort = new ExecVmAuditLogger(),
    private readonly sessionRegistrar: ExecCliSessionRegistrar = new McpExecCliSessionRegistrar(),
    private readonly vmCodeWorkGuard: VmCodeWorkGuardPort = VmCodeWorkGuard.fromEnvironment(),
    private readonly targetResolver: ExecTargetResolver = new RuntimeExecTargetResolver(),
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const command = String(input.command ?? input.cmd ?? '').trim();

    if (!command) {
      return {
        successBoolean: false,
        responseString: 'Input validation failed: Missing required field: command (or cmd)',
      };
    }

    const cwd = input.cwd ? String(input.cwd).trim() : undefined;
    const timeoutMs = normalizeTimeoutMs(input.timeout, 120_000);
    const stdin = input.stdin ? String(input.stdin) : undefined;

    const target = input.target === 'vm' ? 'vm' : undefined;
    const caller = this.callerIdentity();

    // Agent code work (checkouts, worktrees, dependency installs) belongs in the
    // agent's own container, never under the VM's guarded roots.
    if (caller.isAgent && this.targetResolver.resolve(target) === 'vm') {
      const verdict = this.inspectCodeWork(command, cwd, stdin);
      if (!verdict.allowed) {
        try {
          await this.auditLogger.recordRefusal?.(caller.agentId, caller.jobId, command, verdict.action);
        } catch {
          // The refusal stands even if the log write fails.
        }
        return { successBoolean: false, responseString: verdict.message };
      }
    }

    // Prepend cd if a working directory was requested
    let finalCommand = cwd ? `cd ${ cwd } && ${ command }` : command;

    let revoke: (() => void) | undefined;
    try {
      if (this.state?.metadata?.threadId) {
        const session = await this.sessionRegistrar.register(this.state, timeoutMs + 60_000);
        if (session) {
          revoke = session.revoke;
          await session.prepareCliLease?.();
          const quoted = "'" + session.id.replace(/'/g, "'\\''") + "'";
          finalCommand = `export SULLA_TOOL_SESSION=${ quoted }; ${ finalCommand }`;
        }
      }
      if (target === 'vm') {
        await this.auditLogger.record(caller.agentId, caller.jobId, command);
      }

      const res = await this.commandRunner()(finalCommand, [], {
        timeoutMs,
        maxOutputChars: 160_000,
        runInGuest: true,
        ...(target ? { target } : {}),
        stdin,
      });

      if (res.exitCode !== 0) {
        return {
          successBoolean: false,
          responseString: `Command failed with exit code ${ res.exitCode }:\n${ res.stderr || res.stdout }`,
        };
      }

      return {
        successBoolean: true,
        responseString: res.stdout || '(no output)',
      };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error executing command: ${ (error as Error).message }`,
      };
    } finally { revoke?.(); }
  }

  /** A guard defect must never block a command or crash the tool, so it fails open. */
  private inspectCodeWork(command: string, cwd: string | undefined, stdin: string | undefined): VmCodeWorkVerdict {
    try {
      return this.vmCodeWorkGuard.inspect(command, cwd, stdin);
    } catch {
      return { allowed: true };
    }
  }

  /**
   * Who is calling. Any signed agent/job/thread identity, or a graph thread,
   * means an agent; a bare call with none of these is the human or an ops path.
   */
  private callerIdentity(): { isAgent: boolean; agentId?: string; jobId?: string } {
    const context = this.executionContext;
    const metadata = this.state?.metadata as Record<string, any> | undefined;
    const agentId = context?.agent_id ?? metadata?.agentId ?? metadata?.wsChannel;
    const jobId = context?.job_id ?? metadata?.delegatedJobId ?? metadata?.jobId ?? metadata?.modelDecisionTask?.jobId;
    const isAgent = Boolean(context?.agent_id || context?.job_id || context?.thread_id || metadata?.threadId || metadata?.agentId || jobId);

    return { isAgent, agentId, jobId };
  }

}
