// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool } from '../base';
import { GoalsPolicy } from '../../goals/GoalsPolicy';

import type { GoalsPolicyContext } from '../../goals/GoalsPolicy';
import type { ToolResponse } from '../base';

/** Shared caller metadata for all goals tools; no human-goal mutation method is exposed here. */
export abstract class GoalsToolBase extends BaseTool {
  protected readonly policy: GoalsPolicy;

  constructor(policy: GoalsPolicy = new GoalsPolicy()) {
    super();
    this.policy = policy;
  }

  protected context(): GoalsPolicyContext {
    const metadata = this.state?.metadata as Record<string, unknown> | undefined;
    const run = metadata?.heartbeatRun;
    const runId = typeof run === 'string' ? run : run && typeof run === 'object' ? (run as Record<string, unknown>).id : undefined;
    const agentId = this.executionContext?.agent_id ?? (typeof metadata?.agentId === 'string' ? metadata.agentId : undefined);
    const threadId = this.executionContext?.thread_id ?? (typeof metadata?.threadId === 'string' ? metadata.threadId : undefined);
    return {
      ...(agentId ? { agentId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(typeof runId === 'string' && runId ? { heartbeatRun: runId } : {}),
      ...(this.executionContext ? { filesContext: this.executionContext } : {}),
    };
  }

  protected response(ok: boolean, value: unknown): ToolResponse {
    return { successBoolean: ok, responseString: typeof value === 'string' ? value : JSON.stringify(value) ?? '' };
  }
}
