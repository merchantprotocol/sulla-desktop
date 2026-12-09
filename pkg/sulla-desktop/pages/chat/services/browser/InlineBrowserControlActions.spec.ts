// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import { InlineBrowserCardPresenter } from './InlineBrowserCardPresenter';
import { InlineBrowserControlActions } from './InlineBrowserControlActions';

const session = (status: InlineBrowserSessionSnapshot['status']): InlineBrowserSessionSnapshot => ({
  sessionId: 'session-1', rootThreadId: 'root-1', executionThreadId: 'root-1', agentId: 'agent-1',
  url: 'https://example.com/', title: 'Example', lastAction: 'Reading page', lastActionAt: 1,
  status, placement: 'pane', createdAt: 1,
});

describe('InlineBrowserControlActions', () => {
  it('routes needs-you and human-control actions through the shared pane/card store', async() => { // risk: a page in the side pane can leave the agent parked with no hand-back path
    const store = { takeControl: vi.fn(async() => undefined), handBack: vi.fn(async() => undefined) };
    const actions = new InlineBrowserControlActions(store as never, { show: vi.fn() } as never);
    const presenter = new InlineBrowserCardPresenter();

    await actions.run('session-1', presenter.controlAction(session('needs_you')));
    await actions.run('session-1', presenter.controlAction(session('human_control')));

    expect(store.takeControl).toHaveBeenCalledTimes(1);
    expect(store.takeControl).toHaveBeenCalledWith('session-1');
    expect(store.handBack).toHaveBeenCalledTimes(1);
    expect(store.handBack).toHaveBeenCalledWith('session-1');
  });

  it('reports a failed ownership hand-back without claiming that the agent resumed', async() => { // risk: human-control recovery — failed IPC leaves the agent paused and needs a clear recovery signal
    const store = { takeControl: vi.fn(), handBack: vi.fn(async() => { throw new Error('IPC unavailable'); }) };
    const show = vi.fn();
    const actions = new InlineBrowserControlActions(store as never, { show } as never);

    await actions.run('session-1', 'hand_back');

    expect(show).toHaveBeenCalledWith('Could not hand the browser back to Sulla.');
  });
});
