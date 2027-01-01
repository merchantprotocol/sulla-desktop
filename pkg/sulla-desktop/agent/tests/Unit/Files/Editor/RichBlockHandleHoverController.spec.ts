// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { RichBlockHandleHoverController } from '../../../../../pages/files/editor/rich/ui/RichBlockHandleHoverController';

class FakeElement {
  parent: FakeElement | null = null;
  readonly rectTop: number;
  readonly matches = new Set<string>();
  constructor(rectTop = 0, ...selectors: string[]) {
    this.rectTop = rectTop;
    selectors.forEach(selector => this.matches.add(selector));
  }
  closest(selector: string): FakeElement | null {
    return selector.split(',').some(part => this.matches.has(part.trim())) ? this : this.parent?.closest(selector) ?? null;
  }
  contains(node: unknown): boolean { return node === this || node instanceof FakeElement && node.parent === this; }
  getBoundingClientRect(): DOMRect { return { top: this.rectTop } as DOMRect; }
}

class FakeDocument {
  listener: ((event: any) => void) | undefined;
  addEventListener(_type: string, listener: (event: any) => void): void { this.listener = listener; }
  removeEventListener(): void { this.listener = undefined; }
}

const installDomTypes = (): void => {
  (globalThis as any).Element = FakeElement;
  (globalThis as any).Node = FakeElement;
};

const pointer = (target: FakeElement, pointerType: string): any => ({ target, pointerType, relatedTarget: null });

describe('RichBlockHandleHoverController', () => {
  // Story: Jonathon can move straight left from a block to its + handle so that the handle stays clickable.
  // Asked: 2027-01-01 · Source: Files sidebar/browser epic brief, H1.
  // Catches: the 300 ms gutter hide firing while the pointer crosses into the handle.
  it('cancels a scheduled hide when the pointer enters the handle', () => {
    installDomTypes();
    const scheduled: Array<() => void> = [];
    const cancelHide = vi.fn();
    const onTop = vi.fn();
    const controller = new RichBlockHandleHoverController(onTop, (callback: () => void, _delayMs: number): ReturnType<typeof setTimeout> => {
      scheduled.push(callback);
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    }, cancelHide);
    const editor = new FakeElement();
    const canvas = new FakeElement();
    const block = new FakeElement(120, 'p');
    block.parent = editor;
    const handle = new FakeElement(0, '.rich-block-handle');
    controller.pointerMoved(pointer(block, 'mouse'), canvas as any, editor as any);
    controller.pointerLeftHandle();
    expect(scheduled).toHaveLength(1);
    controller.pointerMoved(pointer(handle, 'mouse'), canvas as any, editor as any);
    expect(cancelHide).toHaveBeenCalledWith(1);
    scheduled[0]();
    expect(controller.blockTop).toBe(120);
    expect(onTop).not.toHaveBeenLastCalledWith(null);
  });

  // Story: Jonathon's open block menu keeps the + handle anchored so that its action remains usable.
  // Asked: 2027-01-01 · Source: Files sidebar/browser epic brief, H1.
  // Catches: menu state allowing a delayed hide or changing the anchored handle position.
  it('keeps the handle visible at its anchor while the menu is open', () => {
    installDomTypes();
    const scheduled: Array<() => void> = [];
    const onTop = vi.fn();
    const controller = new RichBlockHandleHoverController(onTop, (callback: () => void, _delayMs: number): ReturnType<typeof setTimeout> => {
      scheduled.push(callback);
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    });
    controller.setMenuOpen(true, 42);
    controller.pointerLeftHandle();
    expect(controller.blockTop).toBe(42);
    expect(scheduled).toHaveLength(0);
    expect(onTop).toHaveBeenLastCalledWith(42);
    controller.setMenuOpen(false);
    expect(scheduled).toHaveLength(1);
    scheduled[0]();
    expect(onTop).toHaveBeenLastCalledWith(null);
  });

  // Story: Jonathon can use the + handle by touch without losing it until touching outside the editor.
  // Asked: 2027-01-01 · Source: Files sidebar/browser epic brief, H1.
  // Catches: touch pinning being cleared by internal pointer movement instead of an outside touch.
  it('pins on touch pointerdown and hides only after an outside touch', () => {
    installDomTypes();
    const scheduled: Array<() => void> = [];
    const onTop = vi.fn();
    const controller = new RichBlockHandleHoverController(onTop, (callback: () => void, _delayMs: number): ReturnType<typeof setTimeout> => {
      scheduled.push(callback);
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    });
    const document = new FakeDocument();
    const canvas = new FakeElement();
    const editor = new FakeElement();
    const block = new FakeElement(75, 'p');
    block.parent = editor;
    controller.attachDocument(document as any, () => canvas as any);
    controller.pointerDown(pointer(block, 'touch'), canvas as any, editor as any);
    controller.pointerLeftCanvas(pointer(new FakeElement(), 'touch'), canvas as any);
    expect(scheduled).toHaveLength(0);
    document.listener?.(pointer(new FakeElement(), 'touch'));
    expect(scheduled).toHaveLength(1);
    scheduled[0]();
    expect(onTop).toHaveBeenLastCalledWith(null);
  });

  // Story: Jonathon's read-only/cleared editor never leaves a stale + handle visible.
  // Asked: 2027-01-01 · Source: Files sidebar/browser epic brief, H1.
  // Catches: clearing editor state leaving the previous block handle mounted.
  it('clears the handle immediately', () => {
    const onTop = vi.fn();
    const controller = new RichBlockHandleHoverController(onTop);
    controller.setMenuOpen(true, 19);
    controller.clear();
    expect(controller.blockTop).toBeNull();
    expect(onTop).toHaveBeenLastCalledWith(null);
  });
});
