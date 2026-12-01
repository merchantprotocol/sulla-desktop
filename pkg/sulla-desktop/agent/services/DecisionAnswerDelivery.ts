// SPDX-License-Identifier: GPL-2.0-or-later
import type { ChatMessage } from '../languagemodels/BaseLanguageModel';
import type { AgentInboxEntry, AgentInboxTarget, AgentMessageEnvelope } from './AgentInbox';
import { DeferredStallInput } from '../app/Services/DeferredStallInput';

export interface DecisionAnswerDeliveryInput {
  id: string;
  attempt: string;
  body: string;
  inputSource: 'keyboard' | 'system';
  expectedMixedReceiver?: string;
}

/** Public messages cannot carry receipt authority; only a privately passed mailbox claim can. */
export class DecisionAnswerDelivery {
  static publicMetadata(value?: Record<string, unknown>): Record<string, unknown> {
    const { decisionAnswerInputs: _inputs, decisionAnswerIds: _ids, ...metadata } = value ?? {};
    return metadata;
  }

  static isAnswerId(id: unknown): id is string {
    return typeof id === 'string' && id.startsWith('decision-answer:');
  }

  static isAnswerEnvelope({ kind, ids }: AgentMessageEnvelope): boolean {
    return (kind === 'human' || kind === 'decision') && this.isAnswerId(ids.messageId);
  }

  /** Called only from the private mailbox wake; a reserved ID alone does not identify a decision. */
  static partition(target: AgentInboxTarget, entries: AgentInboxEntry[], render: (entries: AgentInboxEntry[]) => string):
    { answers: DecisionAnswerDeliveryInput[]; ordinary: AgentInboxEntry[]; receiverAgentId?: string } | undefined {
    const answers: DecisionAnswerDeliveryInput[] = [];
    const ordinary: AgentInboxEntry[] = [];
    const seen = new Set<string>();
    let receiverAgentId: string | undefined;
    for (const entry of entries) {
      const { envelope } = entry;
      const id = envelope.ids.messageId;
      if (!this.isAnswerEnvelope(envelope)) {
        ordinary.push(entry);
        continue;
      }
      const { answerAttempt, threadId } = envelope.ids as typeof envelope.ids & { answerAttempt?: unknown };
      if (id === 'decision-answer:' || !target.threadId || entry.target.threadId !== target.threadId ||
          entry.target.channel !== target.channel || (threadId !== undefined && threadId !== target.threadId) ||
          typeof answerAttempt !== 'string' || !answerAttempt || seen.has(id)) return undefined;
      // The persisted answer row, not the retry target or an ordinary message, identifies the receiver.
      const recorded = entry.target.agentId?.trim();
      if (recorded) {
        if (receiverAgentId && receiverAgentId !== recorded) return undefined;
        receiverAgentId = recorded;
      }
      seen.add(id);
      answers.push({ id, attempt: answerAttempt, body: render([entry]), inputSource: envelope.kind === 'human' ? 'keyboard' : 'system' });
    }
    return { answers, ordinary, receiverAgentId };
  }

  /** After the inbox CAS, replace only this answer's graph history copy with one current input.
   * The persisted display row is separate; neither finding nor replacing it settles delivery. */
  static appendStarted(state: { messages: ChatMessage[] }, answers: DecisionAnswerDeliveryInput[]): void {
    const ids = new Set(answers.map(answer => answer.id));
    state.messages = state.messages.filter(message => !message.id || !ids.has(message.id));
    for (const answer of answers) {
      DeferredStallInput.appendActionable(state, {
        id: answer.id, role: 'user', content: answer.body, timestamp: Date.now(),
        metadata: { source: 'agent_inbox', inputSource: answer.inputSource },
      });
    }
  }
}
