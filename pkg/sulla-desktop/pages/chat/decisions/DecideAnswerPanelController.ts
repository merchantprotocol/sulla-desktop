// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { reactive } from 'vue';

import { answerSelection } from '@pkg/pages/chat/messages/questionAnswer';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';

type DecisionQuestion = NonNullable<DecisionRecord['questions']>[number];

interface DecisionResolveResult {
  settled: boolean;
  reason?: string;
  late?: boolean;
  closed?: boolean;
}

export interface DecisionResolveIpc {
  invoke(channel: 'decisions:resolve', response: DecisionResponse): Promise<DecisionResolveResult>;
}

/** Holds the editable draft and guarded human response flow for one open Decide panel. */
export class DecideAnswerPanelController {
  /** Mirrors the main-process answer limit so the user sees the problem before the IPC refuses it. */
  static readonly MAX_ANSWER_LENGTH = 10_000;

  readonly state = reactive({
    /** Panels stay open independently so opening one never collapses another and shifts rows under the cursor. */
    openDecisionIds: new Set<string>(),
    busyDecisionId: null as string | null,
    choices: new Map<string, Map<number, string[]>>(),
    notes: new Map<string, Map<number, string>>(),
    errors: new Map<string, string>(),
    confirmations: new Map<string, string>(),
  });

  constructor(
    private readonly ipc: DecisionResolveIpc,
    private readonly refresh: () => Promise<void>,
    private readonly actionability: DecisionActionability = new DecisionActionability(),
  ) {}

  get isBusy(): boolean { return this.state.busyDecisionId !== null }

  isOpen(record: DecisionRecord): boolean { return this.state.openDecisionIds.has(record.id) }

  /** Row actions only ever open; repeated clicks keep the same panel open. */
  open(record: DecisionRecord): void {
    this.state.openDecisionIds.add(record.id);
  }

  /** The panel's Close button is the only way to close it. */
  close(record: DecisionRecord): void {
    this.state.openDecisionIds.delete(record.id);
  }

  canAnswer(record: DecisionRecord): boolean {
    return this.actionability.acceptsHumanAnswer(record);
  }

  canDefer(record: DecisionRecord): boolean {
    return this.actionability.isHumanActionable(record);
  }

  isExpired(record: DecisionRecord): boolean {
    return this.actionability.isExpired(record);
  }

  /** The expiry hint is only meaningful while the request is live, has a deadline and can still be deferred. */
  showsExpiry(record: DecisionRecord): boolean {
    return this.actionability.shouldShowExpiryLabel(record) && this.canDefer(record);
  }

  /** Who holds a request that is currently with an agent, and until when; null when the human may act. */
  agentHold(record: DecisionRecord): { agent: string; until?: number } | null {
    if (!this.actionability.isHeldByAgent(record)) return null;
    const route = record.route!;
    const holder = route.chain[route.holderIndex];
    return { agent: holder.label || holder.agentId || 'an agent', until: route.holderDeadline ?? undefined };
  }

  /** A question with nothing to pick from is answered in the human's own words, like the chat card's own answer. */
  isFreeText(question: DecisionQuestion): boolean {
    return !!question.freeText || !question.options?.length;
  }

  selected(record: DecisionRecord, index: number): string[] {
    return this.state.choices.get(record.id)?.get(index) ?? [];
  }

  select(record: DecisionRecord, index: number, label: string, multiSelect: boolean): void {
    if (this.isBusy) return;
    const previous = this.selected(record, index);
    const next = multiSelect
      ? previous.includes(label) ? previous.filter(value => value !== label) : [...previous, label]
      : [label];
    const draft = this.state.choices.get(record.id) ?? new Map<number, string[]>();
    draft.set(index, next);
    this.state.choices.set(record.id, draft);
  }

  note(record: DecisionRecord, index: number): string {
    return this.state.notes.get(record.id)?.get(index) ?? '';
  }

  setNote(record: DecisionRecord, index: number, note: string): void {
    if (this.isBusy) return;
    const draft = this.state.notes.get(record.id) ?? new Map<number, string>();
    draft.set(index, note);
    this.state.notes.set(record.id, draft);
  }

  errorFor(record: DecisionRecord): string | undefined { return this.state.errors.get(record.id) }

  confirmationFor(record: DecisionRecord): string | undefined { return this.state.confirmations.get(record.id) }

  recordedAnswer(record: DecisionRecord, question: DecisionQuestion, index: number): string {
    const answer = record.answers?.find(item => item.question === question.question) ?? record.answers?.[index];
    return answer?.selected.length ? answer.selected.join(', ') : 'No answer was recorded.';
  }

  async submit(record: DecisionRecord, action: DecisionResponse['action']): Promise<boolean> {
    if (this.isBusy) {
      this.state.errors.set(record.id, this.state.busyDecisionId === record.id
        ? 'This answer is already being saved.'
        : 'Another answer is already being saved. Try again in a moment.');
      return false;
    }
    const rejection = this.rejectionFor(record, action);
    if (rejection) {
      this.state.confirmations.delete(record.id);
      this.state.errors.set(record.id, rejection);
      await this.refreshAfterFailure(record);
      return false;
    }
    const answers = record.kind === 'question' && action === 'answered' ? this.answersFor(record) : undefined;
    const invalid = answers ? this.validate(record, answers) : null;
    if (invalid) {
      this.state.confirmations.delete(record.id);
      this.state.errors.set(record.id, invalid);
      return false;
    }

    this.state.busyDecisionId = record.id;
    this.state.errors.delete(record.id);
    this.state.confirmations.delete(record.id);
    try {
      const response: DecisionResponse = {
        id: record.id,
        conversationId: record.conversationId,
        action,
        ...(answers ? { answers } : {}),
      };
      const result = await this.ipc.invoke('decisions:resolve', response);
      if (!result.settled || result.closed) {
        this.state.errors.set(record.id, result.reason?.trim() || 'Your answer was not recorded. Please retry.');
        await this.refreshAfterFailure(record);
        return false;
      }

      this.state.errors.delete(record.id);
      this.state.confirmations.set(record.id, result.reason?.trim() || (action === 'deferred' ? 'Decision deferred.' : 'Decision recorded.'));
      try {
        await this.refresh();
      } catch (error) {
        this.state.errors.set(record.id, `Decision recorded, but the list could not be refreshed: ${ this.describeFailure(error) }`);
      }
      return true;
    } catch (error) {
      this.state.errors.set(record.id, this.describeFailure(error) || 'Decision was not accepted.');
      await this.refreshAfterFailure(record);
      return false;
    } finally {
      this.state.busyDecisionId = null;
    }
  }

  private answersFor(record: DecisionRecord): DecisionResponse['answers'] {
    return record.questions?.map((question, index) => ({
      question: question.question,
      selected: answerSelection(
        this.isFreeText(question) ? [] : this.selected(record, index),
        this.note(record, index),
        !!question.multiSelect,
      ),
    }));
  }

  /** Explains why the guard refuses an action so a click is never silently dropped. */
  private rejectionFor(record: DecisionRecord, action: DecisionResponse['action']): string | null {
    if (DecisionActionability.isAskerEndedExpiry(record)) return 'This request expired because the agent that asked it has ended.';
    if (!this.isActionAllowed(record, action)) {
      if (action === 'deferred' && this.isExpired(record)) return 'This request expired, so it can no longer be deferred.';
      if (action === 'deferred' && this.canAnswer(record)) return 'This request can no longer be deferred.';
      if (this.canAnswer(record)) return 'That action is not available for this request.';
    }
    if (this.canAnswer(record)) return null;
    if (this.isExpired(record)) return 'This request expired.';
    const hold = this.agentHold(record);
    if (hold) return `This request is with ${ hold.agent } right now.`;
    return 'This request is already settled.';
  }

  private validate(record: DecisionRecord, answers: NonNullable<DecisionResponse['answers']>): string | null {
    for (const [index, question] of (record.questions ?? []).entries()) {
      const name = `"${ question.header || question.question }"`;
      const selected = answers[index]?.selected ?? [];
      if (this.isFreeText(question) && !selected.length) return `Write an answer to ${ name } before sending.`;
      if (!selected.length || selected.some(value => !value.trim())) return `Answer ${ name } before sending.`;
      if (!question.multiSelect && selected.length !== 1) return `Choose exactly one answer for ${ name }.`;
      if (selected.some(value => value.length > DecideAnswerPanelController.MAX_ANSWER_LENGTH)) {
        return `The answer to ${ name } is too long (10,000 characters max).`;
      }
    }
    return null;
  }

  private isActionAllowed(record: DecisionRecord, action: DecisionResponse['action']): boolean {
    if (action === 'deferred') return this.actionability.isHumanActionable(record);
    return record.kind === 'approval'
      ? action === 'approved' || action === 'denied'
      : action === 'answered';
  }

  private async refreshAfterFailure(record: DecisionRecord): Promise<void> {
    try {
      await this.refresh();
    } catch (error) {
      const message = this.state.errors.get(record.id) || 'Decision was not accepted.';
      this.state.errors.set(record.id, `${ message } List refresh failed: ${ this.describeFailure(error) }`);
    }
  }

  private describeFailure(error: unknown): string {
    return (error instanceof Error ? error.message : String(error))
      .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').trim();
  }
}
