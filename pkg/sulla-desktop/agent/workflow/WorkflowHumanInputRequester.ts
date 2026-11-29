// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';

export type WorkflowHumanInputReason = 'user-input' | 'needs-user-input' | 'agent-blocked';

export interface WorkflowHumanInputRequest {
  conversationId: string;
  channel:        string;
  reason:         WorkflowHumanInputReason;
  nodeId:         string;
  nodeLabel:      string;
  prompt:         string;
  executionId?:   string;
}

/** The slice of DecisionService a workflow needs to ask the human and read the answer. */
export interface WorkflowHumanInputDecisions {
  requestQuestion(input: Pick<DecisionRecord, 'conversationId' | 'channel' | 'title' | 'questions'> & Partial<Pick<DecisionRecord, 'payload'>>,
    signal?: AbortSignal, options?: { reuseOpenQuestion?: boolean; parkAsker?: boolean }): Promise<{ record: DecisionRecord }>;
  find(id: string): Promise<DecisionRecord | undefined>;
}

/** Lazy lookup keeps the workflow controller free of a DecisionService import cycle. */
class RuntimeWorkflowHumanInputDecisions implements WorkflowHumanInputDecisions {
  async requestQuestion(...args: Parameters<WorkflowHumanInputDecisions['requestQuestion']>) {
    const { decisionService } = await import('../services/DecisionService');
    return decisionService.requestQuestion(...args);
  }

  async find(id: string) {
    const { decisionService } = await import('../services/DecisionService');
    return decisionService.find(id);
  }
}

/**
 * Turns a workflow's request for human input (a user-input node, a node's
 * "needs user input" hand-back, a blocked sub-agent) into one open-text
 * decision: a Decide row and a chat card with the same id. The workflow
 * resumes from that decision's saved answer, never from whichever chat
 * message happened to arrive next.
 */
export class WorkflowHumanInputRequester {
  private static readonly HEADERS: Record<WorkflowHumanInputReason, string> = {
    'user-input':       'Workflow input',
    'needs-user-input': 'Workflow input',
    'agent-blocked':    'Agent blocked',
  };

  constructor(private readonly decisions: WorkflowHumanInputDecisions = new RuntimeWorkflowHumanInputDecisions()) {}

  /** Save the open-text question and return its decision id. */
  async ask(request: WorkflowHumanInputRequest): Promise<string> {
    const prompt = request.prompt.trim() || `${ request.nodeLabel } needs your input.`;
    const question = request.reason === 'user-input' ? prompt : `${ request.nodeLabel } needs your input: ${ prompt }`;
    const { record } = await this.decisions.requestQuestion({
      conversationId: request.conversationId,
      channel:        request.channel,
      title:          question.slice(0, 300),
      questions:      [{ question, header: WorkflowHumanInputRequester.HEADERS[request.reason], freeText: true, options: [] }],
      payload:        {
        workflowHumanInput: request.reason,
        workflowNodeId:     request.nodeId,
        ...(request.executionId ? { workflowExecutionId: request.executionId } : {}),
      },
    }, undefined, { parkAsker: false });
    return record.id;
  }

  /** The saved answer text once the decision is answered; undefined while it is still open. */
  async answer(decisionId: string): Promise<string | undefined> {
    const record = await this.decisions.find(decisionId);
    if (!record || (record.status !== 'answered' && record.attention !== 'answered')) return undefined;
    const text = (record.answers ?? []).flatMap(answer => answer.selected).map(value => value.trim()).filter(Boolean).join('\n');
    return text || undefined;
  }
}
