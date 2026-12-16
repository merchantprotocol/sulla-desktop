// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TabHoverController } from './TabHoverController';

describe('TabHoverController', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const create = () => {
    const show = vi.fn();
    const hide = vi.fn();
    const clock = {
      setTimeout:   (callback: () => void, delay: number) => Number(setTimeout(callback, delay)),
      clearTimeout: (id: number) => clearTimeout(id),
    };
    return { show, hide, hover: new TabHoverController(clock, show, hide) };
  };
  const request = (id: string) => ({
    id,
    anchor: { x: 20, y: 45, aboveY: 5 },
    tabRect: { x: 10, y: 12, width: 40, height: 24 },
    palette: {},
    title: 'Tab',
    status: 'Idle',
    detail: '',
  });

  it('does not show a parked or detached anchor whose visibility changed during the delay', () => {
    const { show, hover } = create();
    let visible = true;
    hover.schedule(() => visible ? request('first') : undefined);
    vi.advanceTimersByTime(349);
    expect(show).not.toHaveBeenCalled();

    visible = false;
    vi.advanceTimersByTime(1);
    expect(show).not.toHaveBeenCalled();
  });

  it('replaces pending hovers and releases only its own visible request on cancellation', () => {
    const { hover, show, hide } = create();
    hover.schedule(() => request('first'));
    vi.advanceTimersByTime(250);
    hover.schedule(() => request('second'));
    vi.advanceTimersByTime(349);
    expect(show).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(show).toHaveBeenCalledExactlyOnceWith(request('second'));

    hover.cancel();
    hover.cancel();
    expect(hide).toHaveBeenCalledExactlyOnceWith('second');
    hover.schedule(() => request('third'));
    hover.cancel();
    vi.advanceTimersByTime(350);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it('cancelPending cancels an unshown timer without hiding an already-visible interactive card', () => {
    const { hover, show, hide } = create();

    hover.schedule(() => request('pre-show'));
    vi.advanceTimersByTime(100);
    hover.cancelPending();
    vi.advanceTimersByTime(350);
    expect(show).not.toHaveBeenCalled();

    hover.schedule(() => request('visible-card'));
    vi.advanceTimersByTime(350);
    expect(show).toHaveBeenCalledTimes(1);
    expect(hover.activeId).toBe('visible-card');

    // Leaving the tab toward the card must NOT hide the already-visible card.
    hover.cancelPending();
    expect(hide).not.toHaveBeenCalled();
    expect(hover.activeId).toBe('visible-card');

    // Full cancel still hides it.
    hover.cancel();
    expect(hide).toHaveBeenCalledExactlyOnceWith('visible-card');
  });

  it('does not hide or re-show when schedule() is called again for the same already-visible tabId', () => {
    const { hover, show, hide } = create();

    hover.schedule(() => ({ ...request('card-a'), tabId: 'tab-a' }), 'tab-a');
    vi.advanceTimersByTime(350);
    expect(show).toHaveBeenCalledTimes(1);
    expect(hover.activeTabId).toBe('tab-a');

    // Re-entering the same tab while the hover card is open (or being edited) must be a no-op.
    hover.schedule(() => ({ ...request('card-a-2'), tabId: 'tab-a' }), 'tab-a');
    vi.advanceTimersByTime(500);
    expect(hide).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledTimes(1);
    expect(hover.activeId).toBe('card-a');

    // Force-cancel still sends force=true even after a non-forced cancel.
    hover.cancel(false);
    expect(hide).toHaveBeenCalledWith('card-a');
    hover.cancel(true);
    expect(hide).toHaveBeenLastCalledWith('card-a', true);
  });

  it('allows re-hovering the same tab after onClosed(id) fires from main', () => {
    const { hover, show, hide } = create();

    hover.schedule(() => ({ ...request('card-a-1'), tabId: 'tab-a' }), 'tab-a');
    vi.advanceTimersByTime(350);
    expect(show).toHaveBeenCalledTimes(1);

    // Main-side dismissal notifies renderer via tab-hover:closed -> onClosed(id).
    hover.onClosed('card-a-1');
    expect(hover.activeId).toBeUndefined();
    expect(hover.activeTabId).toBeUndefined();

    // Re-hovering the exact same tab A must schedule and emit show again.
    hover.schedule(() => ({ ...request('card-a-2'), tabId: 'tab-a' }), 'tab-a');
    vi.advanceTimersByTime(350);
    expect(hide).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'card-a-2', tabId: 'tab-a' }));
  });

  it('protects active inline editing from hovering or cancelling on another tab until closed', () => {
    const { hover, show, hide } = create();

    hover.schedule(() => ({ ...request('card-a'), tabId: 'tab-a' }), 'tab-a');
    vi.advanceTimersByTime(350);
    expect(show).toHaveBeenCalledTimes(1);

    hover.onEditingChanged('card-a', true);
    expect(hover.isEditing).toBe(true);

    // Hovering tab B while editing tab A must not clobber tab A's state or emit show/hide.
    hover.schedule(() => ({ ...request('card-b'), tabId: 'tab-b' }), 'tab-b');
    vi.advanceTimersByTime(500);
    expect(show).toHaveBeenCalledTimes(1);
    expect(hide).not.toHaveBeenCalled();
    expect(hover.activeId).toBe('card-a');
    expect(hover.activeTabId).toBe('tab-a');

    // Non-forced cancel is also ignored during active editing.
    hover.cancel(false);
    expect(hide).not.toHaveBeenCalled();
    expect(hover.activeId).toBe('card-a');

    // Stale close of another id does not clear active edit; matching onClosed resets cleanly.
    hover.onClosed('unrelated-id');
    expect(hover.activeId).toBe('card-a');
    hover.onClosed('card-a');
    expect(hover.isEditing).toBe(false);
    expect(hover.activeId).toBeUndefined();

    hover.schedule(() => ({ ...request('card-b'), tabId: 'tab-b' }), 'tab-b');
    vi.advanceTimersByTime(350);
    expect(show).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'card-b', tabId: 'tab-b' }));
  });
});
