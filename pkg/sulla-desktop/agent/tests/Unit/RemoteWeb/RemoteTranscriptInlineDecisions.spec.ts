/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

// @ts-expect-error ESM plain-JS module served by remote-web
import { TranscriptFormatter } from '../../../../remote-web/transcript.js';
// @ts-expect-error ESM plain-JS module served by remote-web
import { RemoteViewsRenderer } from '../../../../remote-web/views.js';

describe('Mobile PWA inline question and approval cards', () => {
  it('keeps tool_question and tool_approval messages in brief, standard, and detailed views even with empty content', () => {
    const formatter = new TranscriptFormatter();
    const messages = [
      { id: 'u1', role: 'user', kind: 'user', content: 'Deploy?', createdAt: 1 },
      { id: 'q1', role: 'system', kind: 'tool_question', content: '', questionId: 'dec-1', createdAt: 2 },
      { id: 'a1', role: 'system', kind: 'tool_approval', content: '', approvalId: 'dec-2', createdAt: 3 },
      { id: 'r1', role: 'assistant', kind: 'sulla', content: 'Card saved above.', createdAt: 4 },
    ];

    for (const level of ['brief', 'standard', 'detailed']) {
      const ids = formatter.filterMessages(messages, level).map((m: any) => m.id);
      expect(ids).toEqual(['u1', 'q1', 'a1', 'r1']);
    }
  });

  it('renders an interactive card inline when live and a settled card with saved answers otherwise', () => {
    const views = new RemoteViewsRenderer();
    const baseState: any = {
      selectedTabId:        'tab-1',
      selectedThreadId:     'thread-1',
      tabs:                 [{ tabId: 'tab-1', backendThreadId: 'thread-1', chatThreadId: 'thread-1', title: 'CardSniper' }],
      messagesByThread:     new Map([[
        'thread-1',
        [
          {
            id:         'm-live',
            role:       'system',
            kind:       'tool_question',
            content:    'Deploy Track B?',
            questionId: 'q-live',
            createdAt:  10,
          },
          {
            id:         'm-done',
            role:       'system',
            kind:       'tool_question',
            content:    'Earlier choice?',
            questionId: 'q-done',
            status:     'answered',
            questions:  [{ question: 'Earlier choice?', options: [{ label: 'Yes' }] }],
            answers:    [{ question: 'Earlier choice?', selected: ['Yes'] }],
            createdAt:  5,
          },
        ],
      ]]),
      streamingByThread:    new Map(),
      activityByThread:     new Map(),
      runningThreads:       new Set(),
      dismissedDecisionIds: new Set(),
      questionAnswers:      new Map(),
      detailLevel:          'standard',
      decisions:            [{
        id:             'q-live',
        kind:           'question',
        conversationId: 'thread-1',
        title:          'Deploy Track B?',
        questions:      [{ question: 'Deploy Track B?', options: ['Approve & Deploy Live', 'Hold'] }],
      }],
    };

    const { bodyHtml } = views.buildChatParts(baseState);
    expect(bodyHtml).toContain('data-decision-anchor="q-live"');
    expect(bodyHtml).toContain('Approve &amp; Deploy Live');
    expect(bodyHtml).toContain('data-action="submit-question"');
    expect(bodyHtml).toContain('data-decision-anchor="q-done"');
    expect(bodyHtml).toContain('Answered');
    expect(bodyHtml).toContain('Earlier choice?');
    expect(bodyHtml).toContain('Yes');
  });
});
