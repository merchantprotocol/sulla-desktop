// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import type { ChatPaneTimers } from '@pkg/pages/chat/services/pane/ChatPaneFileWatcher';
import { ChatPaneSplitGeometry } from '@pkg/pages/chat/services/pane/ChatPaneSplitGeometry';
import { ChatPaneWebSession } from '@pkg/pages/chat/services/pane/ChatPaneWebSession';

class ManualTimers implements ChatPaneTimers {
  private next = 1;
  readonly pending = new Map<number, () => void>();
  setTimeout(callback: () => void): number { const id = this.next++; this.pending.set(id, callback); return id }
  clearTimeout(handle: unknown): void { this.pending.delete(handle as number) }
  fireAll(): void { const callbacks = [...this.pending.values()]; this.pending.clear(); callbacks.forEach(callback => callback()) }
}

/** Replays the guest's main-frame events for one successful top-level load, the way Electron emits them. */
function guestLoads(session: ChatPaneWebSession, url: string): void {
  session.navigationStarted(url, true, false);
  session.navigated(url);
  session.loadFinished();
}

describe('chat pane web session (top-level guest)', () => {
  it('a blocked first address leaves a usable guest: typing a public address loads it and the pane becomes ready', () => {
    // risk: the editable address bar can't recover from a refused agent URL (pane stuck in error)
    const session = new ChatPaneWebSession('http://192.168.1.10/admin', new ManualTimers());
    expect(session.initialSource()).toBe('about:blank');
    expect(session.snapshot()).toMatchObject({ status: 'error', error: ChatPaneWebSession.PRIVATE_MESSAGE, address: 'http://192.168.1.10/admin' });

    // The blank starting document finishing must not mark the pane ready.
    session.navigated('about:blank');
    session.loadFinished();
    expect(session.snapshot().status).toBe('error');

    const command = session.navigate('example.com');
    expect(command).toEqual({ type: 'load', url: 'https://example.com/' });
    expect(session.snapshot()).toMatchObject({ status: 'loading', address: 'https://example.com/' });
    // The blank document can finish after the address was submitted (command queued until dom-ready): still loading.
    session.loadFinished();
    expect(session.snapshot().status).toBe('loading');
    guestLoads(session, 'https://example.com/');
    expect(session.snapshot()).toMatchObject({ status: 'ready', error: '', address: 'https://example.com/' });
  });

  it('nested iframes navigating, loading or failing never change the address or status', () => {
    // risk: data accuracy — the address bar showing an embedded ad/frame URL, or a false "couldn't load"
    const timers = new ManualTimers();
    const session = new ChatPaneWebSession('https://example.com/page', timers);
    guestLoads(session, 'https://example.com/page');
    const ready = session.snapshot();

    session.navigationStarted('https://ads.example.net/frame', false, false);
    session.navigatedInPage('https://ads.example.net/frame#step', false);
    session.loadFailed(-27, 'https://framed.example.org/', false);
    session.loadFailed(-20, 'http://10.0.0.5/', false);
    expect(session.snapshot()).toEqual(ready);
    expect(timers.pending.size).toBe(0);

    // The page's own same-document navigation does move the address, without a reload state.
    session.navigatedInPage('https://example.com/page#section', true);
    expect(session.snapshot()).toMatchObject({ status: 'ready', address: 'https://example.com/page#section' });
  });

  it('main-frame failures and blocked redirects show an error; reload re-runs the load', () => {
    // risk: a silently blank pane when the page or a redirect target is refused
    const session = new ChatPaneWebSession('https://example.com/', new ManualTimers());
    guestLoads(session, 'https://example.com/');
    session.navigationStarted('http://127.0.0.1:8080/', true, false);
    session.loadFailed(-20, 'http://127.0.0.1:8080/', true);
    expect(session.snapshot()).toMatchObject({ status: 'error', error: ChatPaneWebSession.PRIVATE_MESSAGE, address: 'http://127.0.0.1:8080/' });
    expect(session.reload()).toBeNull(); // still refused before reaching the guest

    expect(session.navigate('https://example.com/')).toEqual({ type: 'load', url: 'https://example.com/' });
    guestLoads(session, 'https://example.com/');
    expect(session.reload()).toEqual({ type: 'reload' });
    session.loadFailed(-3, 'https://example.com/', true); // aborted, not a failure
    expect(session.snapshot().status).toBe('loading');
  });

  it('a crashed guest is replaced on the next reload or address', () => {
    // risk: an unrecoverable pane after the page's renderer dies
    const session = new ChatPaneWebSession('https://example.com/', new ManualTimers());
    guestLoads(session, 'https://example.com/');
    session.guestGone();
    expect(session.snapshot().status).toBe('error');
    expect(session.reload()).toEqual({ type: 'remount', url: 'https://example.com/' });
    expect(session.navigate('https://example.org/')).toEqual({ type: 'load', url: 'https://example.org/' });
  });

  it('a slow page times out, and still becomes ready if it finishes late', () => {
    // risk: a false permanent "took too long" on a page that did load
    const timers = new ManualTimers();
    const session = new ChatPaneWebSession('https://example.com/', timers);
    session.navigated('https://example.com/');
    timers.fireAll();
    expect(session.snapshot().status).toBe('error');
    session.loadFinished();
    expect(session.snapshot()).toMatchObject({ status: 'ready', error: '' });
  });
});

describe('chat pane split geometry', () => {
  it('matches the mockup split (share of the row including the 48px rail) and drags without jumping', () => {
    // risk: data accuracy of the stored per-chat split — the divider jumping when grabbed
    const geometry = new ChatPaneSplitGeometry();
    const lead = geometry.lead(48);
    // 1440px window: the mockup's chat column is 30% of 1440 = 432px, after the rail.
    expect(geometry.chatWidth(30, 1392, lead)).toBeCloseTo(432);
    // Grabbing the divider where it is drawn reproduces the stored ratio.
    expect(geometry.ratioAt(48 + 432, 48, 1392)).toBeCloseTo(30);
    // A wide sidebar to the left is not counted as rail.
    expect(geometry.lead(300)).toBe(ChatPaneSplitGeometry.MAX_LEAD_PX);
    expect(geometry.lead(0)).toBe(0);
  });
});
