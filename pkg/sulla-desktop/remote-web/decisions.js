// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Handles interactive Question & Approval cards in the Mobile PWA:
 * single/multi-select option picking, custom free-text answers, submission,
 * and local dismissal.
 */
export class DecisionInteractionController {
  constructor(api, state, onChange) {
    this.api = api;
    this.state = state;
    this.onChange = onChange;
    this.inFlightIds = new Set();
  }

  updateCustomInput(id, questionIndex, value) {
    const draft = { ...(this.state.questionAnswers.get(id) || {}) };
    draft[questionIndex] = { ...(draft[questionIndex] || {}), custom: value };
    this.state.questionAnswers.set(id, draft);
  }

  pickOption(id, questionIndex, option, multiSelect) {
    const draft = { ...(this.state.questionAnswers.get(id) || {}) };
    const prev = Array.isArray(draft[questionIndex]?.selected) ? [...draft[questionIndex].selected] : [];
    const next = multiSelect
      ? (prev.includes(option) ? prev.filter(v => v !== option) : [...prev, option])
      : [option];
    draft[questionIndex] = { ...(draft[questionIndex] || {}), selected: next };
    this.state.questionAnswers.set(id, draft);
    this.onChange();
  }

  async submitQuestion(id, conversationId) {
    if (this.inFlightIds.has(id)) return;
    const decision = this.state.decisions.find(d => d.id === id);
    if (!decision) return;
    const questions = Array.isArray(decision.questions) && decision.questions.length
      ? decision.questions
      : [{ question: decision.title, options: [] }];
    const draft = this.state.questionAnswers.get(id) || {};
    const answers = questions.map((q, qi) => {
      const picked = Array.isArray(draft[qi]?.selected) ? draft[qi].selected : [];
      const custom = String(draft[qi]?.custom || '').trim();
      const selected = custom ? [...picked, custom] : picked;
      return { question: q.question || decision.title, selected };
    });
    if (answers.some(a => a.selected.length === 0)) {
      this.state.error = 'Choose an option or type an answer before submitting.';
      this.onChange();
      return;
    }
    this.inFlightIds.add(id);
    try {
      await this.api.resolveDecision(id, { conversationId, action: 'answered', answers });
      this.state.decisions = this.state.decisions.filter(d => d.id !== id);
      this.state.questionAnswers.delete(id);
      if (!this.hasVisibleDecisions(conversationId)) this.state.decisionsExpanded = false;
    } catch (err) {
      const msg = err.message || 'Could not submit answer';
      this.state.error = msg;
      if (err.status === 409 && /already|no longer|expired|ended/i.test(msg)) {
        this.state.decisions = this.state.decisions.filter(d => d.id !== id);
        this.state.questionAnswers.delete(id);
        if (!this.hasVisibleDecisions(conversationId)) this.state.decisionsExpanded = false;
      }
    } finally {
      this.inFlightIds.delete(id);
    }
    this.onChange();
  }

  async resolveApproval(id, conversationId, action) {
    if (this.inFlightIds.has(id)) return;
    this.inFlightIds.add(id);
    try {
      await this.api.resolveDecision(id, { conversationId, action });
      this.state.decisions = this.state.decisions.filter(d => d.id !== id);
      if (!this.hasVisibleDecisions(conversationId)) this.state.decisionsExpanded = false;
    } catch (err) {
      const msg = err.message || 'Could not resolve approval';
      this.state.error = msg;
      if (err.status === 409 && /already|no longer|expired|ended/i.test(msg)) {
        this.state.decisions = this.state.decisions.filter(d => d.id !== id);
        if (!this.hasVisibleDecisions(conversationId)) this.state.decisionsExpanded = false;
      }
    } finally {
      this.inFlightIds.delete(id);
    }
    this.onChange();
  }

  dismiss(id) {
    this.state.dismissedDecisionIds?.add(id);
    this.state.decisions = this.state.decisions.filter(d => d.id !== id);
    this.state.questionAnswers.delete(id);
    if (!this.hasVisibleDecisions(this.state.selectedThreadId)) this.state.decisionsExpanded = false;
    this.onChange();
  }

  dismissAllForThread(threadId) {
    if (!threadId) return;
    const remaining = [];
    for (const d of this.state.decisions || []) {
      const match = d.conversationId === threadId || d.displayConversationId === threadId;
      if (match) {
        this.state.dismissedDecisionIds?.add(d.id);
        this.state.questionAnswers.delete(d.id);
      } else {
        remaining.push(d);
      }
    }
    this.state.decisions = remaining;
    this.state.decisionsExpanded = false;
    this.onChange();
  }

  hasVisibleDecisions(threadId) {
    if (!threadId) return false;
    return (this.state.decisions || []).some(d => d.conversationId === threadId || d.displayConversationId === threadId);
  }
}
