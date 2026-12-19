// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import { InlineBrowserPaneAction } from './InlineBrowserPaneAction';

const session = (overrides: Partial<InlineBrowserSessionSnapshot> = {}): InlineBrowserSessionSnapshot => ({
  sessionId: 'inline-session', rootThreadId: 'root-chat', executionThreadId: 'worker-thread', agentId: 'worker',
  jobId: 'job-9', taskIndex: 2, url: 'https://example.test/', title: 'Example', lastAction: 'Opened Example',
  lastActionAt: 10, status: 'acting', placement: 'chat', createdAt: 1, ...overrides,
});

describe('InlineBrowserPaneAction', () => {
  it('resolves the exact child execution by root thread, job, task, and execution identity', async() => { // risk: opening a sibling or parent browser instead of the selected worker's live session
    const target = session();
    const sessions = [
      session({ sessionId: 'root-session', executionThreadId: 'root-chat', jobId: undefined, taskIndex: undefined }),
      session({ sessionId: 'sibling', taskIndex: 1 }),
      session({ sessionId: 'other-root', rootThreadId: 'another-chat' }),
      target,
    ];
    const setPlacement = vi.fn().mockResolvedValue(undefined);
    const showInPane = vi.fn();
    const action = new InlineBrowserPaneAction(
      { forThread: (rootThreadId: string) => sessions.filter(item => item.rootThreadId === rootThreadId), setPlacement } as any,
      () => 'root-chat', showInPane, () => new Date(1234),
    );

    expect(action.sessionForWorker('job-9', 2)).toBe(target);
    await expect(action.openWorker('job-9', 2)).resolves.toBe(true);
    expect(setPlacement).toHaveBeenCalledExactlyOnceWith('inline-session', 'pane');
    expect(showInPane).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      threadId: 'root-chat', item: { kind: 'inline-browser', sessionId: 'inline-session', title: 'Example' }, origin: 'user',
    }));
  });

  it('shows no worker entry action when that worker has no live browser session', async() => { // risk: a dead entry point creates a phantom empty browser pane
    const setPlacement = vi.fn();
    const showInPane = vi.fn();
    const action = new InlineBrowserPaneAction({ forThread: () => [session({ status: 'closed' })], setPlacement } as any, () => 'root-chat', showInPane);

    expect(action.sessionForWorker('job-9', 2)).toBeNull();
    await expect(action.openWorker('job-9', 2)).resolves.toBe(false);
    expect(setPlacement).not.toHaveBeenCalled();
    expect(showInPane).not.toHaveBeenCalled();
  });
});
