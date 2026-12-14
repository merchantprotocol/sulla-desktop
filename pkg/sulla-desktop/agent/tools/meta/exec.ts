// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { runCommand } from '../util/CommandRunner';
import { normalizeTimeoutMs } from '../util/timeoutUnits';
import { ExecVmAuditLogger, type ExecVmAuditPort } from './ExecVmAuditLogger';
import type { BaseThreadState } from '../../nodes/Graph';
import { hostPort } from '@pkg/utils/instance';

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
  private workflowRunnerCredential?: string;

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
  ) {
    super();
  }

  /** A workflow run credential is bound by the authenticated tool API, not exposed in the tool schema. */
  bindWorkflowRunnerCredential(credential: string): void {
    this.workflowRunnerCredential = credential;
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const target = input.target === 'vm' ? 'vm' : undefined;
    const workflowRunnerCredential = target === 'vm' ? this.workflowRunnerCredential : undefined;
    this.workflowRunnerCredential = undefined;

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
    let commandInput = stdin;

    // Prepend cd if a working directory was requested
    let finalCommand = cwd ? `cd ${ cwd } && ${ command }` : command;

    // Only the authenticated tool API binds a runner credential, and only for a
    // workflow-manager VM exec call (see chatCompletionsServer). When the
    // manager is down, WorkflowSchedulerService's in-process fallback runs
    // workflows inside Desktop and calls this tool directly: there is no run
    // credential, so the command takes the existing path below and the guest
    // CLI keeps using the guest-wide /etc/sulla-env bearer, as before.
    if (workflowRunnerCredential) {
      // The workflow runner secret enters the guest over stdin, never argv or a file.
      // Shell children (including Python subprocesses) inherit it as an environment variable.
      const managerUrl = `http://127.0.0.1:${ hostPort(30122) }`;
      finalCommand = `IFS= read -r SULLA_WORKFLOW_RUN_TOKEN || exit 126; export SULLA_WORKFLOW_RUN_TOKEN; SULLA_WORKFLOW_MANAGER_URL='${ managerUrl }'; export SULLA_WORKFLOW_MANAGER_URL; unset SULLA_TOOL_SESSION SULLA_MCP_SESSION_TOKEN SULLA_API_TOKEN SULLA_TOOL_API_URL; ${ finalCommand }`;
      commandInput = `${ workflowRunnerCredential }\n${ stdin ?? '' }`;
    }

    let revoke: (() => void) | undefined;
    try {
      if (!workflowRunnerCredential && this.state?.metadata?.threadId) {
        const session = await this.sessionRegistrar.register(this.state, timeoutMs + 60_000);
        if (session) {
          revoke = session.revoke;
          await session.prepareCliLease?.();
          const quoted = "'" + session.id.replace(/'/g, "'\\''") + "'";
          finalCommand = `export SULLA_TOOL_SESSION=${ quoted }; ${ finalCommand }`;
        }
      }
      if (target === 'vm') {
        const metadata = this.state?.metadata as Record<string, any> | undefined;
        await this.auditLogger.record(
          this.executionContext?.agent_id ?? metadata?.agentId ?? metadata?.wsChannel,
          this.executionContext?.job_id ?? metadata?.delegatedJobId ?? metadata?.jobId ?? metadata?.modelDecisionTask?.jobId,
          command,
        );
      }

      const res = await this.commandRunner()(finalCommand, [], {
        timeoutMs,
        maxOutputChars: 160_000,
        runInGuest: true,
        ...(target ? { target } : {}),
        stdin: commandInput,
      });

      const stdout = this.redactWorkflowCredential(res.stdout, workflowRunnerCredential);
      const stderr = this.redactWorkflowCredential(res.stderr, workflowRunnerCredential);

      if (res.exitCode !== 0) {
        return {
          successBoolean: false,
          responseString: `Command failed with exit code ${ res.exitCode }:\n${ stderr || stdout }`,
        };
      }

      return {
        successBoolean: true,
        responseString: stdout || '(no output)',
      };
    } catch (error) {
      const message = this.redactWorkflowCredential(error instanceof Error ? error.message : String(error), workflowRunnerCredential);
      return {
        successBoolean: false,
        responseString: `Error executing command: ${ message }`,
      };
    } finally { revoke?.(); }
  }

  private redactWorkflowCredential(value: string, credential?: string): string {
    return credential ? value.split(credential).join('[REDACTED workflow run credential]') : value;
  }

}
