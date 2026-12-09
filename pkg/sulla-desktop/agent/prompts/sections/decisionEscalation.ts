// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentAwarenessPolicy } from '../../services/AgentAwarenessPolicy';
import type { PromptBuildContext, PromptSection } from '../SystemPromptBuilder';

type ManagerToolName = 'spawn_agent' | 'agents_directory' | 'list_agents' | 'check_agent_jobs' | 'send_job_message' | 'stop_agent_job'
  | 'start_agent_conversation' | 'send_agent_message' | 'read_agent_conversation' | 'close_agent_conversation' | 'promote_to_tab' | 'answer_decision';

export const DECISION_ESCALATION_GUIDANCE = `## Questions from your sub-agents

A \`[Decision from <agent> (decision <id>)]\` is a question or approval from one of your descendants. Any ancestor in its parent chain may answer; for approvals use \`action:"approve"\` or \`action:"deny"\`, and for questions use \`action:"answer"\` or pass it upward with a short note. Base the choice on your instructions and available facts; never claim the human selected an option or gave consent they did not give.`;

/** Only agents with both network awareness and an agent-management tool need holder guidance. */
export class DecisionEscalationPromptSection {
  private readonly managerToolNames = [
    'spawn_agent', 'agents_directory', 'list_agents', 'check_agent_jobs', 'send_job_message', 'stop_agent_job',
    'start_agent_conversation', 'send_agent_message', 'read_agent_conversation', 'close_agent_conversation', 'promote_to_tab', 'answer_decision',
  ] as const;

  constructor(private readonly awarenessPolicy = new AgentAwarenessPolicy()) {}

  build(ctx: PromptBuildContext): PromptSection | null {
    if (!this.awarenessPolicy.canSeeOtherAgents({ agent_awareness: ctx.agentAwareness }) || !this.canManageAgents(ctx)) return null;
    return { id: 'decision_escalation', content: DECISION_ESCALATION_GUIDANCE, priority: 41, cacheStability: 'stable' };
  }

  private canManageAgents(ctx: PromptBuildContext): boolean {
    const tools = ctx.agentConfig?.tools;
    if (!tools?.length) return true;
    return tools.some(tool => {
      const normalized = tool.trim().toLowerCase().replace(/\//g, '_').replace(/^(?:agents|meta)_/, '');
      return this.managerToolNames.includes(normalized as ManagerToolName);
    });
  }
}

export function buildDecisionEscalationSection(ctx: PromptBuildContext): PromptSection | null {
  return new DecisionEscalationPromptSection(ctx.agentAwarenessPolicy).build(ctx);
}
