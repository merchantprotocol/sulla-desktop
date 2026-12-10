// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TopicLog } from '../../services/SullaLogger';

export interface ExecVmAuditPort {
  record(agentId: string | undefined, jobId: string | undefined, command: string): void | Promise<void>;
  /** Records a VM command refused for agent code work. Optional so older ports keep working. */
  recordRefusal?(agentId: string | undefined, jobId: string | undefined, command: string, action: string): void | Promise<void>;
}

/** Writes a payload-safe audit line for each explicit runtime-VM command. */
export class ExecVmAuditLogger implements ExecVmAuditPort {
  constructor(
    private readonly topic: () => Pick<TopicLog, 'info'> | Promise<Pick<TopicLog, 'info'>> = async() => {
      const { SullaLogger } = await import('../../services/SullaLogger');
      return SullaLogger.topic('agent-vm-exec');
    },
  ) {}

  async record(agentId: string | undefined, jobId: string | undefined, command: string): Promise<void> {
    const safeAgentId = this.safeIdentifier(agentId);
    const safeJobId = this.safeIdentifier(jobId);
    const safeCommand = this.redactCommand(command);

    try {
      (await this.topic()).info('VM exec agent_id=%s job_id=%s command=%s', safeAgentId, safeJobId, safeCommand);
    } catch {
      // A diagnostic write must not prevent the requested command from running.
    }
  }

  async recordRefusal(agentId: string | undefined, jobId: string | undefined, command: string, action: string): Promise<void> {
    // Only the head of the command is kept, after redaction, so no secret or payload lands in the log.
    const head = this.redactCommand(command).slice(0, 120);

    try {
      (await this.topic()).info('VM exec refused (agent code work) agent_id=%s job_id=%s action=%s command=%s', this.safeIdentifier(agentId), this.safeIdentifier(jobId), this.safeIdentifier(action), head);
    } catch {
      // Logging a refusal must never turn it into a crash.
    }
  }

  private safeIdentifier(value: string | undefined): string {
    return typeof value === 'string' ? value.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 120) || 'unknown' : 'unknown';
  }

  private redactCommand(command: string): string {
    return command
      // Redact shell assignments so values exported inline are never persisted.
      .replace(/(^|\s|[;&|])((?:export\s+)?[A-Za-z_][A-Za-z0-9_]*)=(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;&|]+)/g, '$1$2=[REDACTED]')
      // Redact common secret-bearing CLI options, including namespaced flags.
      .replace(/(--[A-Za-z0-9_-]*(?:token|secret|password|passphrase|api[_-]?key|credential|authorization)[A-Za-z0-9_-]*(?:=|\s+))(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;&|]+)/gi, '$1[REDACTED]')
      // Authorization headers commonly carry a scheme and token as separate words.
      .replace(/(authorization\s*:\s*)(?:Bearer\s+)?[^'"\s,}]+(?:\s+[^'"\s,}]+)?/gi, '$1[REDACTED]')
      // Common credential headers can carry secrets outside Authorization too.
      .replace(/((?:cookie|set-cookie|proxy-authorization|x-[\w-]*(?:token|key|secret|credential|auth))\s*:\s*)(?:Bearer\s+)?[^'"\s,}]+(?:\s+[^'"\s,}]+)?/gi, '$1[REDACTED]')
      // Redact credentials in JSON-like command arguments and URL query strings.
      .replace(/(["']?[A-Za-z0-9_-]*(?:access[_-]?token|refresh[_-]?token|token|secret|password|passphrase|api[_-]?key|credential|authorization)[A-Za-z0-9_-]*["']?\s*:\s*)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^,\s}\]]+)/gi, '$1[REDACTED]')
      .replace(/([?&](?:access[_-]?token|refresh[_-]?token|token|secret|password|api[_-]?key|authorization)=)[^&#\s]+/gi, '$1[REDACTED]')
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
      .replace(/(https?:\/\/[^/\s:@]+:)[^@/\s]+@/gi, '$1[REDACTED]@')
      .replace(/[\r\n\t]+/g, ' ')
      .slice(0, 1_000);
  }
}
