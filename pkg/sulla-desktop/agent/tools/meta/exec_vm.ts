// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { runCommand } from '../util/CommandRunner';
import { clampTimeoutMs } from '../util/timeoutUnits';
import { ExecVmAuditLogger, type ExecVmAuditPort } from './ExecVmAuditLogger';

/** Explicit runtime-VM shell route; ordinary worker exec remains container-local. */
export class ExecVmWorker extends BaseTool {
  name = '';
  description = '';

  schemaDef = {
    command:    { type: 'string' as const, optional: true, description: 'The exact shell command to run in the Sulla runtime VM' },
    cmd:        { type: 'string' as const, optional: true, description: 'Alias for command' },
    cwd:        { type: 'string' as const, optional: true, description: 'Working directory in the Sulla runtime VM' },
    timeoutSec: { type: 'number' as const, optional: true, description: 'Timeout in seconds (default 120)' },
    stdin:      { type: 'string' as const, optional: true, description: 'Optional stdin data to pipe into the command' },
  };

  constructor(
    private readonly commandRunner: typeof runCommand = runCommand,
    private readonly auditLogger: ExecVmAuditPort = new ExecVmAuditLogger(),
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
    const timeoutMs = this.timeoutMs(input.timeoutSec);
    const stdin = input.stdin ? String(input.stdin) : undefined;
    let finalCommand = cwd ? `cd ${ this.quoteShellArg(cwd) } && ${ command }` : command;

    let revoke: (() => void) | undefined;
    try {
      if (this.state?.metadata?.threadId) {
        const { getMCPServerHost } = await import('@pkg/main/MCPServerHost');
        const host = getMCPServerHost();
        if (host.running) {
          const session = host.registerSession(this.state, timeoutMs + 60_000);
          revoke = session.revoke;
          await session.prepareCliLease?.();
          const quoted = "'" + session.id.replace(/'/g, "'\\''") + "'";
          finalCommand = `export SULLA_TOOL_SESSION=${ quoted }; ${ finalCommand }`;
        }
      }

      const metadata = this.state?.metadata as Record<string, any> | undefined;
      this.auditLogger.record(
        this.executionContext?.agent_id ?? metadata?.agentId ?? metadata?.wsChannel,
        this.executionContext?.job_id ?? metadata?.delegatedJobId ?? metadata?.jobId ?? metadata?.modelDecisionTask?.jobId,
        command,
      );

      const result = await this.commandRunner(finalCommand, [], {
        timeoutMs,
        maxOutputChars: 160_000,
        target: 'vm',
        stdin,
      });

      if (result.exitCode !== 0) {
        return {
          successBoolean: false,
          responseString: `Command failed with exit code ${ result.exitCode }:\n${ result.stderr || result.stdout }`,
        };
      }

      return {
        successBoolean: true,
        responseString: result.stdout || '(no output)',
      };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error executing command: ${ (error as Error).message }`,
      };
    } finally { revoke?.(); }
  }

  private timeoutMs(timeoutSec: unknown): number {
    if (timeoutSec === undefined || timeoutSec === null || timeoutSec === '') return 120_000;
    const seconds = Number(timeoutSec);
    return Number.isFinite(seconds) && seconds > 0 ? clampTimeoutMs(seconds * 1_000) : 120_000;
  }

  private quoteShellArg(value: string): string {
    if (/^[A-Za-z0-9_\-./:=@]+$/.test(value)) return value;
    return `'${ value.split("'").join("'\"'\"'") }'`;
  }
}
