// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import { InlineBrowserCardPresenter } from './InlineBrowserCardPresenter';

const session = (status: InlineBrowserSessionSnapshot['status'], overrides: Partial<InlineBrowserSessionSnapshot> = {}): InlineBrowserSessionSnapshot => ({
  sessionId: 'session-1', rootThreadId: 'root-1', executionThreadId: 'root-1', agentId: 'agent-1',
  url: 'https://example.com/account?tab=activity', title: 'Example', lastAction: 'Reading account activity',
  lastActionAt: 1_000, status, placement: 'chat', createdAt: 500, ...overrides,
});

describe('InlineBrowserCardPresenter', () => {
  it('maps ownership, needs-you, and page-error snapshots to the corresponding card state and copy', () => { // risk: human control — a browser pause or actionable failure must be unmistakable
    const presenter = new InlineBrowserCardPresenter();

    expect(presenter.state('human_control')).toBe('control');
    expect(presenter.activity(session('human_control'))).toBe("You're in control");
    expect(presenter.attention(session('human_control'))).toContain('waiting');
    expect(presenter.controlAction(session('human_control'))).toBe('hand_back');
    expect(presenter.state('needs_you')).toBe('needs');
    expect(presenter.activity(session('needs_you'))).toBe('Needs you');
    expect(presenter.attention(session('needs_you', { needsYouReason: 'Enter the two-step code.' }))).toBe('Enter the two-step code.');
    expect(presenter.controlAction(session('needs_you'))).toBe('take_control');
    expect(presenter.state('error')).toBe('error');
    expect(presenter.attention(session('error', { errorMessage: 'Connection timed out.' }))).toBe('Connection timed out.');
    expect(presenter.controlAction(session('error'))).toBe('take_control');
    expect(presenter.controlAction(session('loading'))).toBe('take_control');
    expect(presenter.controlAction(session('idle'))).toBe('take_control');
  });

  it('keeps an expanded card live through loading and after opening a separate tab', () => { // risk: browser continuity — navigation or opening a normal tab must not hide the agent's live page
    const presenter = new InlineBrowserCardPresenter();

    expect(presenter.showsLivePage(session('loading'), true)).toBe(true);
    expect(presenter.showsSummaryRow(session('loading'), true)).toBe(false);
    expect(presenter.showsLivePage(session('acting', { placement: 'tab' }), true)).toBe(true);
    expect(presenter.showsSummaryRow(session('acting', { placement: 'tab' }), true)).toBe(false);
    expect(presenter.showsLivePage(session('acting', { placement: 'tab' }), false)).toBe(false);
  });

  it('derives a read-only address and a site label from the latest URL', () => { // risk: user awareness — the card must identify the page currently being controlled
    const presenter = new InlineBrowserCardPresenter();
    const current = session('acting');

    expect(presenter.site(current)).toBe('example.com');
    expect(presenter.address(current)).toEqual({ host: 'example.com', path: '/account?tab=activity' });
  });
});
