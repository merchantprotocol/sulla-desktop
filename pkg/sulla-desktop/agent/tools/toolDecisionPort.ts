// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionAgentAction, DecisionOutcome, DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';

/** The approval surface a tool call needs. Desktop's DecisionService satisfies it structurally. */
export type ToolDecisionRequest = Omit<DecisionRecord, 'id' | 'status' | 'createdAt' | 'expiresAt'>;

export interface ToolDecisionHandle {
  readonly record: DecisionRecord;
  readonly result: Promise<DecisionOutcome>;
}

export interface AgentDecisionAnswerPort {
  answerAsAgent(threadId: string, decisionId: string, action: DecisionAgentAction, answers?: DecisionResponse['answers'], note?: string): Promise<{ settled: boolean; reason?: string }>;
}

export interface QuestionChatResolvePort {
  resolveQuestionInChat(
    threadId: string,
    input: { decisionId: string; answerSummary?: string; answers?: DecisionResponse['answers'] },
  ): Promise<{ settled: boolean; reason?: string }>;
  dismissOutdatedQuestionInChat?(
    threadId: string,
    input: { decisionId: string; reason?: string },
  ): Promise<{ settled: boolean; reason?: string }>;
}

export interface ToolDecisionPort {
  requiresApproval(toolName: string): Promise<boolean>;
  request(input: ToolDecisionRequest, timeoutMs?: number, signal?: AbortSignal): Promise<ToolDecisionHandle>;
  answerAsAgent?: AgentDecisionAnswerPort['answerAsAgent'];
  resolveQuestionInChat?: QuestionChatResolvePort['resolveQuestionInChat'];
  dismissOutdatedQuestionInChat?: QuestionChatResolvePort['dismissOutdatedQuestionInChat'];
  /** Look up a scoped existing decision by opaque local payload; never used to dispatch on its own. */
  findApprovalForPayload?(key: string, value: string): Promise<DecisionRecord | undefined>;
}

/**
 * The port a runtime without the Desktop approval inbox gets. Every tool counts as approval-gated and
 * every request is refused, so nothing runs unapproved. Desktop main replaces it at startup.
 */
export class UnavailableToolDecisionPort implements ToolDecisionPort {
  async requiresApproval(): Promise<boolean> {
    return true;
  }

  async request(): Promise<ToolDecisionHandle> {
    throw new Error('Approval is unavailable in this runtime. Nothing was executed.');
  }

  async answerAsAgent(): Promise<{ settled: boolean; reason: string }> {
    return { settled: false, reason: 'Decision answering is unavailable in this runtime.' };
  }

  async resolveQuestionInChat(): Promise<{ settled: boolean; reason: string }> {
    return { settled: false, reason: 'Question chat sync is unavailable in this runtime.' };
  }

  async dismissOutdatedQuestionInChat(): Promise<{ settled: boolean; reason: string }> {
    return { settled: false, reason: 'Question chat sync is unavailable in this runtime.' };
  }

  async findApprovalForPayload(): Promise<undefined> {
    return undefined;
  }
}

/** Holds the approval port that tool calls use. Desktop main registers the real DecisionService at startup. */
export class ToolDecisionPortRegistry {
  private port: ToolDecisionPort = new UnavailableToolDecisionPort();

  register(port: ToolDecisionPort): void {
    this.port = port;
  }

  resolve(): ToolDecisionPort {
    return this.port;
  }

  resolveAgentAnswerPort(): AgentDecisionAnswerPort {
    return typeof this.port.answerAsAgent === 'function'
      ? this.port as AgentDecisionAnswerPort
      : new UnavailableToolDecisionPort();
  }

  resolveQuestionChatPort(): QuestionChatResolvePort {
    return typeof this.port.resolveQuestionInChat === 'function'
      ? this.port as QuestionChatResolvePort
      : new UnavailableToolDecisionPort();
  }
}

export const toolDecisionPort = new ToolDecisionPortRegistry();
