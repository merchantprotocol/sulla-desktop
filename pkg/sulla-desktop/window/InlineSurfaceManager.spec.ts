// SPDX-License-Identifier: GPL-2.0-or-later
import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import type { InlineBrowserViewSource, InlineBrowserHumanInputSink } from '@pkg/main/browserTabs/InlineBrowserPorts';
import { InlineSurfaceManager } from './InlineSurfaceManager';

class TestSurfaceWindow extends EventEmitter {
  readonly id: number;
  destroyed = false;
  readonly operations: string[] = [];
  readonly contentView = {
    addChildView: (view: TestSurfaceView) => { this.operations.push(`attach:${ view.id }`); },
    removeChildView: (view: TestSurfaceView) => { this.operations.push(`detach:${ view.id }`); },
  };

  constructor(id: number) { super(); this.id = id; }
  isDestroyed(): boolean { return this.destroyed; }
  show(): void { this.operations.push('show-window'); }
  focus(): void { this.operations.push('focus-window'); }
}

class TestSurfaceView {
  readonly id: string;
  destroyed = false;
  readonly operations: string[] = [];
  readonly webContents = new EventEmitter() as EventEmitter & { isDestroyed(): boolean };

  constructor(id: string) {
    this.id = id;
    this.webContents.isDestroyed = () => this.destroyed;
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.operations.push(`bounds:${ bounds.x },${ bounds.y },${ bounds.width },${ bounds.height }`);
  }
  focus(): void { this.operations.push('focus-view'); }
  show(): void { this.operations.push('show-view'); }
  moveTop(): void { this.operations.push('move-top'); }
}

describe('InlineSurfaceManager', () => {
  it('attaches, updates and hides without changing focus or route state', () => {
    // risk: agent browser placement steals the human's active tab, app window or focus
    const owner = new TestSurfaceWindow(11);
    const view = new TestSurfaceView('surface-a');
    const source: InlineBrowserViewSource = { getView: () => view as never, ownerWindowId: () => owner.id };
    const sink: InlineBrowserHumanInputSink = { onHumanInput: vi.fn() };
    const manager = new InlineSurfaceManager(source, sink, { fromId: () => owner as never }, () => false);

    expect(manager.setBounds('session-a', { x: 12, y: 30, width: 420, height: 260 }, true)).toBe(true);
    expect(manager.ownsView(view as never)).toBe(true);
    expect(manager.setBounds('session-a', { x: 20, y: 40, width: 460, height: 300 }, true)).toBe(true);
    expect(manager.setBounds('session-a', { x: 20, y: 40, width: 460, height: 300 }, false)).toBe(true);

    expect(manager.ownsView(view as never)).toBe(false);
    expect(owner.operations).toEqual(['attach:surface-a', 'detach:surface-a']);
    expect(view.operations).toEqual(['bounds:12,30,420,260', 'bounds:20,40,460,300']);
    expect(owner.operations).not.toContain('show-window');
    expect(owner.operations).not.toContain('focus-window');
    expect(view.operations).not.toContain('focus-view');
    expect(view.operations).not.toContain('show-view');
    expect(view.operations).not.toContain('move-top');
  });

  it('keeps multiple session surfaces attached at once and cleans them up on close', () => {
    // risk: concurrent agents in one chat detach or replace each other's view
    const owner = new TestSurfaceWindow(12);
    const views = new Map([['first', new TestSurfaceView('first-view')], ['second', new TestSurfaceView('second-view')]]);
    const source: InlineBrowserViewSource = {
      getView: sessionId => views.get(sessionId) as never ?? null,
      ownerWindowId: () => owner.id,
    };
    const manager = new InlineSurfaceManager(source, { onHumanInput: vi.fn() }, { fromId: () => owner as never }, () => false);

    manager.setBounds('first', { x: 10, y: 10, width: 300, height: 200 }, true);
    manager.setBounds('second', { x: 10, y: 230, width: 300, height: 200 }, true);

    expect(owner.operations).toEqual(['attach:first-view', 'attach:second-view']);
    expect(manager.ownsView(views.get('first') as never)).toBe(true);
    expect(manager.ownsView(views.get('second') as never)).toBe(true);
    manager.closeSession('first');
    expect(owner.operations.at(-1)).toBe('detach:first-view');
    expect(manager.ownsView(views.get('first') as never)).toBe(false);
    expect(manager.ownsView(views.get('second') as never)).toBe(true);
    manager.closeWindow(owner.id);
    expect(owner.operations.slice(-1)).toEqual(['detach:second-view']);
  });

  it('offsets and clips a tab-host card, detaches while its host is hidden, and re-adds above a raised host', () => { // risk: native inline page is misplaced, clipped outside its chat, or hidden behind a reattached tab host
    const owner = new TestSurfaceWindow(18);
    const view = new TestSurfaceView('hosted-view');
    const manager = new InlineSurfaceManager(
      { getView: () => view as never, ownerWindowId: () => owner.id },
      { onHumanInput: vi.fn() },
      { fromId: () => owner as never },
      () => false,
    );
    let onHostLayout: ((bounds: { x: number; y: number; width: number; height: number } | null, raised: boolean) => void) | undefined;
    manager.setHostLayout('hosted-session', {
      key: {},
      observe: listener => {
        onHostLayout = listener;
        listener({ x: 24, y: 32, width: 90, height: 90 }, false);
        return vi.fn();
      },
    });

    manager.setBounds('hosted-session', { x: 80, y: 60, width: 100, height: 100 }, true);
    expect(view.operations).toEqual(['bounds:104,92,10,30']);
    expect(owner.operations).toEqual(['attach:hosted-view']);

    onHostLayout?.({ x: 24, y: 32, width: 90, height: 90 }, true);
    expect(owner.operations).toEqual(['attach:hosted-view', 'attach:hosted-view']);
    onHostLayout?.(null, false);
    expect(owner.operations).toEqual(['attach:hosted-view', 'attach:hosted-view', 'detach:hosted-view']);
    onHostLayout?.({ x: 24, y: 32, width: 90, height: 90 }, true);

    expect(view.operations).toEqual(['bounds:104,92,10,30', 'bounds:104,92,10,30', 'bounds:104,92,10,30']);
    expect(owner.operations).toEqual(['attach:hosted-view', 'attach:hosted-view', 'detach:hosted-view', 'attach:hosted-view']);
    manager.closeAll();
  });

  it('releases the attached view and input listener when its owner window closes', () => {
    // risk: a closed chat window retains native views or session listeners
    const owner = new TestSurfaceWindow(14);
    const view = new TestSurfaceView('closing-view');
    const manager = new InlineSurfaceManager(
      { getView: () => view as never, ownerWindowId: () => owner.id },
      { onHumanInput: vi.fn() },
      { fromId: () => owner as never },
      () => false,
    );
    manager.setBounds('closing-session', { x: 1, y: 1, width: 200, height: 100 }, true);

    owner.destroyed = true;
    owner.emit('closed');

    expect(manager.ownsView(view as never)).toBe(false);
    expect(view.webContents.listenerCount('input-event')).toBe(0);
    expect(owner.listenerCount('closed')).toBe(0);
  });

  it('ignores synthetic input and reports one human takeover until the agent is handed back', () => {
    // risk: agent-generated input is misreported as a human takeover or human typing spams takeover
    const owner = new TestSurfaceWindow(13);
    const view = new TestSurfaceView('input-view');
    const onHumanInput = vi.fn();
    let synthetic = true;
    const manager = new InlineSurfaceManager(
      { getView: () => view as never, ownerWindowId: () => owner.id },
      { onHumanInput },
      { fromId: () => owner as never },
      () => synthetic,
    );
    manager.setBounds('input-session', { x: 1, y: 1, width: 200, height: 100 }, true);
    const event = view.webContents.listeners('input-event')[0] as (event: unknown, input: { type: string }) => void;

    event({}, { type: 'mouseDown' });
    synthetic = false;
    event({}, { type: 'mouseDown' });
    event({}, { type: 'keyDown' });
    expect(onHumanInput).toHaveBeenCalledTimes(1);
    expect(onHumanInput).toHaveBeenCalledWith('input-session');
    manager.resetHumanInput('input-session');
    event({}, { type: 'char' });
    expect(onHumanInput).toHaveBeenCalledTimes(2);
  });
});
