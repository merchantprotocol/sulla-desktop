// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import * as path from 'node:path';

import { GUEST_AGENT_WORKSPACES_ROOT, GUEST_CONVERSATIONS_ROOT } from './GuestRuntimeTransport';

export interface ResolvedAgentProviderWorkspace {
  /** Conversation/job-private guest storage; cleanup and resume always use this path. */
  storageWorkspacePath: string;
  /** Stable, provider-visible cwd derived only from the graph agent identity. */
  providerWorkspacePath: string;
  /** One private source per session mounted at the stable destination in its container. */
  bindMount: string;
}

/** Separates durable private bytes from the stable path exposed to provider CLIs. */
export class AgentProviderWorkspaceResolver {
  constructor(
    private readonly aliasRoot = '/workspace/sulla-agents',
    private readonly hashAgentIdentity: (agentId: string) => string = AgentProviderWorkspaceResolver.sha256,
  ) {}

  resolve(agentId: string, storageWorkspacePath: string): ResolvedAgentProviderWorkspace {
    if (typeof agentId !== 'string' || !agentId.trim() || agentId.includes('\0')) {
      throw new Error('Agent provider workspace requires a valid graph identity');
    }

    const storagePath = path.posix.resolve(storageWorkspacePath);
    if (!this.isPrivateGuestWorkspace(storagePath)) {
      throw new Error('Agent provider workspace storage must be under a private guest workspace root');
    }

    const digest = this.hashAgentIdentity(agentId);
    if (!/^[a-f0-9]{24}$/.test(digest)) throw new Error('Agent provider workspace identity hash is invalid');
    const providerWorkspacePath = path.posix.join(this.aliasRoot, digest);

    return {
      storageWorkspacePath: storagePath,
      providerWorkspacePath,
      bindMount: `${ storagePath }:${ providerWorkspacePath }:rw`,
    };
  }

  private isPrivateGuestWorkspace(candidate: string): boolean {
    return [GUEST_AGENT_WORKSPACES_ROOT, GUEST_CONVERSATIONS_ROOT]
      .some(root => candidate.startsWith(`${ path.posix.resolve(root) }/`));
  }

  private static sha256(agentId: string): string {
    return crypto.createHash('sha256').update(agentId).digest('hex').slice(0, 24);
  }
}
