// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { runCommand } from '../util/CommandRunner';
import { normalizeTimeoutMs } from '../util/timeoutUnits';
import { ExecVmAuditLogger, type ExecVmAuditPort } from './ExecVmAuditLogger';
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
      const target = input.target === 'vm' ? 'vm' : undefined;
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

}
