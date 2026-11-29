// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { reactive } from 'vue';

import { answerSelection } from '@pkg/pages/chat/messages/questionAnswer';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';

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
  readonly state = reactive({
    openDecisionId: null as string | null,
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

  isOpen(record: DecisionRecord): boolean { return this.state.openDecisionId === record.id }

  toggle(record: DecisionRecord): void {
    this.state.openDecisionId = this.isOpen(record) ? null : record.id;
  }

  canAnswer(record: DecisionRecord): boolean {
    return this.actionability.acceptsHumanAnswer(record);
  }

  canDefer(record: DecisionRecord): boolean {
    return this.actionability.isHumanActionable(record);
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

  recordedAnswer(record: DecisionRecord, question: NonNullable<DecisionRecord['questions']>[number], index: number): string {
    const answer = record.answers?.find(item => item.question === question.question) ?? record.answers?.[index];
    return answer?.selected.length ? answer.selected.join(', ') : 'No answer was recorded.';
  }

  async submit(record: DecisionRecord, action: DecisionResponse['action']): Promise<boolean> {
    if (this.isBusy || !this.canAnswer(record) || !this.isActionAllowed(record, action)) return false;

    this.state.busyDecisionId = record.id;
    this.state.errors.delete(record.id);
    this.state.confirmations.delete(record.id);
    try {
      const answers = record.kind === 'question' && action === 'answered' ? this.answersFor(record) : undefined;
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
      selected: answerSelection(this.selected(record, index), this.note(record, index), !!question.multiSelect),
    }));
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
