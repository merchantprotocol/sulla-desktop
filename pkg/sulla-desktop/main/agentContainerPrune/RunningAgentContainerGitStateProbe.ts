// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import {
  AGENT_WORKSPACE_GIT_STATE_SCRIPT,
  AGENT_WORKSPACE_GIT_STATE_WRAPPER,
  AgentWorkspaceGitStateParser,
} from '@pkg/agent/services/AgentWorkspaceGitStateRecorder';
import type { AgentContainerGitSafetyVerdict } from './AgentContainerGitSafetyGate';
import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';
import type { GuestScriptRunnerPort } from './GuestConversationWorkspaceRemover';

/** Inspects a live container by ID; persistence-hash workspace paths are never used as identity. */
export class RunningAgentContainerGitStateProbe {
  constructor(
    private readonly guest: GuestScriptRunnerPort,
    private readonly parser = new AgentWorkspaceGitStateParser(),
    private readonly timeoutMs = 30_000,
  ) {}

  async check(container: AgentContainerInventoryItem): Promise<AgentContainerGitSafetyVerdict> {
    if (!container.running || !container.id) return this.unknown('container is not running or has no Docker id');
    const roots = [...new Set([container.workingDir, '/workspace'].filter((value): value is string => this.isRoot(value)))];
    if (!roots.length) return this.unknown('container has no inspectable workspace root');
    const timeoutSeconds = Math.max(1, Math.floor(this.timeoutMs / 1000) - 2);
    try {
      const stdout = await this.guest.run([
        'docker', 'exec', container.id, 'sh', '-c', AGENT_WORKSPACE_GIT_STATE_WRAPPER,
        'sulla-git-state-wrapper', String(timeoutSeconds), AGENT_WORKSPACE_GIT_STATE_SCRIPT, ...roots,
      ], '', this.timeoutMs);
      const scan = this.parser.parse(stdout);
      if (!scan.completed || scan.scanErrors.length || scan.unknownCounts.length || scan.missingHeads.length || !scan.repos.length) {
        return this.unknown(`docker-exec Git scan incomplete (repos=${ scan.repos.length }, errors=${ scan.scanErrors.length }, unknownCounts=${ scan.unknownCounts.length }, missingHeads=${ scan.missingHeads.length })`);
      }
      const unsafe = scan.repos.filter(repo => repo.dirtyFiles > 0 || repo.unpushedCommits > 0);
      if (unsafe.length) {
        return {
          safe: false,
          reason: 'unpushed-work',
          message: `running container ${ container.name } (job ${ container.labels['com.sulla.job-id'] ?? 'unknown' }) has ${ unsafe.length } dirty or unpushed repository/repositories; it will be stopped only for a verified recovery backup`,
        };
      }
      return { safe: true, proof: `docker exec proved ${ scan.repos.length } workspace repositories clean` };
    } catch (error) {
      return this.unknown(`docker-exec Git scan failed: ${ String(error).slice(0, 240) }`);
    }
  }

  private isRoot(value: string | null | undefined): value is string {
    return Boolean(value && path.posix.isAbsolute(value) && path.posix.normalize(value) === value && !/[\r\n\0]/.test(value));
  }

  private unknown(message: string): AgentContainerGitSafetyVerdict {
    return { safe: false, reason: 'git-state-unknown', message };
  }
}
