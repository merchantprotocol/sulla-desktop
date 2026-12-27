// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { resolveAgentIdentity } from '../../utils/agentIdentity';

/** The calling graph's metadata, as BaseTool exposes it in `this.state.metadata`. */
export interface WorkspaceResetCallerMetadata {
  agentId?:       string;
  wsChannel?:     string;
  routedAgentId?: string;
}

export type WorkspaceResetCallerDecision =
  | { allowed: true; caller: string }
  | { allowed: false; reason: string };

/**
 * Who may confirm `workspaces/reset_workspace`. A reset stops every attached
 * writer's commands and rebuilds the container, so only manager agents may
 * run it; any agent may still preview it (confirm omitted). The caller is the
 * agent definition slug the tool's graph runs as (`metadata.agentId`, then the
 * channel, then the routed agent id); an unknown caller is refused.
 */
export class WorkspaceResetCallerPolicy {
  static readonly MANAGER_AGENTS: readonly string[] = Object.freeze([
    'coding-manager', 'director', 'account-manager', 'project-manager',
  ]);

  decide(metadata: WorkspaceResetCallerMetadata | null | undefined): WorkspaceResetCallerDecision {
    const caller = (resolveAgentIdentity(metadata) || String(metadata?.routedAgentId ?? '').trim()).toLowerCase();
    if (!caller) {
      return { allowed: false, reason: 'Not reset: cannot verify the calling agent. Only manager agents (' + WorkspaceResetCallerPolicy.MANAGER_AGENTS.join(', ') + ') may confirm a workspace reset.' };
    }
    if (!WorkspaceResetCallerPolicy.MANAGER_AGENTS.includes(caller)) {
      return { allowed: false, reason: `Not reset: ${ caller } may not reset a shared workspace. Only manager agents (${ WorkspaceResetCallerPolicy.MANAGER_AGENTS.join(', ') }) may confirm it; ask your manager.` };
    }
    return { allowed: true, caller };
  }
}
