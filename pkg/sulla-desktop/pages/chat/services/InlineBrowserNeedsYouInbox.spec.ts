// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import { InlineBrowserNeedsYouInbox } from './InlineBrowserNeedsYouInbox';

const session = (sessionId: string, status: InlineBrowserSessionSnapshot['status'] = 'needs_you', rootThreadId = 'root-chat'): InlineBrowserSessionSnapshot => ({
  sessionId, rootThreadId, executionThreadId: rootThreadId, agentId: 'agent', url: 'https://example.test/', title: 'Example',
  lastAction: 'Needs your help', lastActionAt: 30, status, needsYouReason: 'Complete the sign-in challenge', placement: 'chat', createdAt: 1,
});

const decision = (id: string, sessionId: string, createdAt: number, status: DecisionRecord['status'] = 'pending', rootThreadId = 'root-chat'): DecisionRecord => ({
  id, conversationId: rootThreadId, channel: 'agent', title: 'Browser needs you', kind: 'question', status,
  attention: 'active', createdAt, expiresAt: 10, questions: [{ question: 'Complete the sign-in challenge', task: true, options: [{ label: 'Done' }] }],
  payload: { answerRoute: 'inbox', inlineBrowserSessionId: sessionId },
});

describe('InlineBrowserNeedsYouInbox', () => {
  it('projects one jump-only waiting row per live browser session and keeps the durable task as source of truth', () => { // risk: a browser challenge is invisible in Waiting on you or duplicated for retry records
    const inbox = new InlineBrowserNeedsYouInbox();
    const rows = inbox.forThread('root-chat', [session('browser-1'), session('browser-2', 'human_control')], [
      decision('old-request', 'browser-1', 12),
      decision('new-request', 'browser-1', 30),
      decision('other-chat', 'browser-1', 40, 'pending', 'other-root'),
      decision('answered', 'browser-2', 20, 'answered'),
    ], 50);

    expect(rows).toEqual([{
      kind: 'inline-browser', id: 'inline-browser:browser-1', rootThreadId: 'root-chat', executionThreadId: 'root-chat', sessionId: 'browser-1', title: 'Browser needs you',
      detail: 'Complete the sign-in challenge', createdAt: 30,
    }]);
  });

  it('omits closed sessions and dismissed or settled durable tasks', () => { // risk: stale challenges keep a waiting-on-you badge after the human resolved or closed them
    const inbox = new InlineBrowserNeedsYouInbox();
    const rows = inbox.forThread('root-chat', [session('closed', 'closed'), session('active')], [
      decision('closed-request', 'closed', 10),
      { ...decision('dismissed-request', 'active', 20), attention: 'dismissed' },
    ], 50);

    expect(rows).toEqual([]);
  });
});
