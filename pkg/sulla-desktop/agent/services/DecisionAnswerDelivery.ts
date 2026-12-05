// SPDX-License-Identifier: GPL-2.0-or-later
export interface DecisionAnswerDeliveryInput { id: string; attempt: string; body: string; }
/** Public messages cannot carry receipt authority; only a privately passed mailbox claim can. */
export class DecisionAnswerDelivery {
  static messageId(decisionId: string): string { return `decision-follow-up:${ decisionId }` }
  static sendId(decisionId: string): string { return `decision-answer:${ decisionId }` }
  static transcriptMessageId(decisionId: string): string { return `user_${ this.sendId(decisionId) }` }

  static decisionIdFromMessageId(messageId: unknown): string | undefined {
    const prefix = 'decision-follow-up:';
    const decisionId = typeof messageId === 'string' && messageId.startsWith(prefix) ? messageId.slice(prefix.length) : '';
    return decisionId && decisionId.length <= 128 ? decisionId : undefined;
  }

  static decisionIdFromOutboxId(messageId: unknown): string | undefined {
    const prefix = 'decision-answer:';
    const decisionId = typeof messageId === 'string' && messageId.startsWith(prefix) ? messageId.slice(prefix.length) : '';
    return decisionId && decisionId.length <= 128 ? decisionId : undefined;
  }

  static publicMetadata(value?: Record<string, unknown>): Record<string, unknown> {
    const { decisionAnswerInputs: _inputs, decisionAnswerIds: _ids, ...metadata } = value ?? {};
    return metadata;
  }
}
