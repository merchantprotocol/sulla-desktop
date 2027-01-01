// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

// Placement of the selection bubble and the link editor on the first lines of a document
// (UX-EXPECTATIONS D-series, re-audit 4). jsdom has no layout, so a small page-layout model
// supplies the rects the browser would: the editor shell fills the viewport, the canvas
// starts below the document header, and each paragraph is one 24px line.

import { mount, type VueWrapper } from '@vue/test-utils';
import { TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

import RichMarkdownEditingArea from '../../RichMarkdownEditingArea.vue';
import { JsdomLayoutShim } from './RichEditorTestHarness';

interface Box { left:number; top:number; right:number; bottom:number }

const BUBBLE_HEIGHT = 38;
const BUBBLE_WIDTH = 220;
const LINK_EDITOR_FLOOR = 160;
const LINE_HEIGHT = 24;
const LINE_GAP = 8;
const CHAR_WIDTH = 8;

interface PageLayout { viewportWidth:number; viewportHeight:number; canvasTop:number; proseInset:number }

/** The rects a real browser would report for the shell, canvas, ProseMirror host and text. */
class PageLayoutModel {
  constructor(readonly layout:PageLayout) {}

  rect(box:Box):DOMRect {
    return { ...box, width:box.right - box.left, height:box.bottom - box.top, x:box.left, y:box.top, toJSON:() => ({}) } as DOMRect;
  }

  shell():Box { return { left:0, top:0, right:this.layout.viewportWidth, bottom:this.layout.viewportHeight }; }
  canvas():Box { return { left:0, top:this.layout.canvasTop, right:this.layout.viewportWidth, bottom:this.layout.viewportHeight }; }
  prose():Box {
    const { canvasTop, proseInset, viewportWidth, viewportHeight } = this.layout;
    return { left:proseInset, top:canvasTop, right:viewportWidth - proseInset, bottom:viewportHeight };
  }

  /** Top of the Nth (0-based) top-level block. */
  lineTop(index:number):number { return this.prose().top + 4 + index * (LINE_HEIGHT + LINE_GAP); }

  coordsAt(view:EditorView, position:number):DOMRect {
    const resolved = view.state.doc.resolve(Math.min(position, view.state.doc.content.size));
    const index = Math.max(0, resolved.depth > 0 ? resolved.index(0) : Math.min(resolved.index(0), view.state.doc.childCount - 1));
    const column = resolved.depth > 0 ? resolved.parentOffset : 0;
    const left = this.prose().left + column * CHAR_WIDTH, top = this.lineTop(index);
    return this.rect({ left, right:left, top, bottom:top + LINE_HEIGHT });
  }
}

/** Mounts the real RichMarkdownEditingArea inside a .document-editor-shell with a layout model. */
class OverlayPlacementFixture {
  readonly shell = document.createElement('main');
  private readonly shim = new JsdomLayoutShim();
  private readonly originalBounding = Element.prototype.getBoundingClientRect;
  private readonly originalViewport = { width:window.innerWidth, height:window.innerHeight };
  private wrapper?:VueWrapper;
  private captured?:EditorView;

  constructor(readonly page:PageLayoutModel) {
    this.shell.classList.add('document-editor-shell');
  }

  mount(source:string):this {
    this.shim.install();
    const page = this.page, shell = this.shell;
    Object.defineProperty(window, 'innerWidth', { configurable:true, value:page.layout.viewportWidth });
    Object.defineProperty(window, 'innerHeight', { configurable:true, value:page.layout.viewportHeight });
    Element.prototype.getBoundingClientRect = function(this:Element) {
      if (this === shell) return page.rect(page.shell());
      if (this.classList.contains('rich-editor-canvas')) return page.rect(page.canvas());
      if (this.classList.contains('ProseMirror') || this.classList.contains('rich-prose-host')) return page.rect(page.prose());
      return page.rect({ left:0, top:0, right:0, bottom:0 });
    };
    document.body.append(this.shell);
    const original = EditorView.prototype.setProps;
    const fixture = this;
    const spy = vi.spyOn(EditorView.prototype, 'setProps').mockImplementation(function(this:EditorView, props) {
      fixture.captured = this;
      return original.call(this, props);
    });
    this.wrapper = mount(RichMarkdownEditingArea, { attachTo:this.shell, props:{ modelValue:source, readOnly:false } });
    spy.mockRestore();
    if (!this.captured) throw new Error('RichMarkdownEditingArea did not create an editor view');
    vi.spyOn(this.captured, 'coordsAtPos').mockImplementation(position => page.coordsAt(this.captured!, position));
    return this;
  }

  get view():EditorView { return this.captured!; }

  /** Selects `text` and returns its on-screen box. */
  async select(text:string):Promise<Box> {
    let from = -1;
    this.view.state.doc.descendants((node, position) => {
      if (from < 0 && node.isText && node.text?.includes(text)) from = position + node.text.indexOf(text);
      return from < 0;
    });
    if (from < 0) throw new Error(`Text not found in editor: ${ JSON.stringify(text) }`);
    const to = from + text.length;
    this.view.dispatch(this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, from, to)));
    await nextTick();
    const start = this.page.coordsAt(this.view, from), end = this.page.coordsAt(this.view, to);
    return { left:start.left, top:start.top, right:end.right, bottom:end.bottom };
  }

  async openLinkEditor():Promise<void> {
    this.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key:'k', code:'KeyK', ctrlKey:true, bubbles:true, cancelable:true }));
    await nextTick();
  }

  /** Viewport box of the selection bubble, or null when hidden. */
  bubble():Box | null {
    const element = this.shell.querySelector<HTMLElement>('.rich-selection-toolbar');
    if (!element) return null;
    return this.overlayBox(element, BUBBLE_WIDTH, BUBBLE_HEIGHT);
  }

  /** Viewport box of the link editor at its full allowed height, or null when closed. */
  linkEditor():Box | null {
    const element = this.shell.querySelector<HTMLElement>('.rich-link-popover');
    if (!element) return null;
    const maxHeight = Number.parseFloat(element.style.maxHeight);
    return this.overlayBox(element, 340, Number.isFinite(maxHeight) ? maxHeight : LINK_EDITOR_FLOOR);
  }

  private overlayBox(element:HTMLElement, width:number, height:number):Box {
    const canvas = this.page.canvas(), style = element.style;
    const left = canvas.left + Number.parseFloat(style.left || '0');
    // A flipped overlay is anchored by CSS bottom with top:auto (or no top at all).
    const anchoredByBottom = style.bottom !== '' && style.bottom !== 'auto' && (style.top === '' || style.top === 'auto');
    if (anchoredByBottom) {
      const bottom = canvas.bottom - Number.parseFloat(style.bottom);
      return { left, right:left + width, top:bottom - height, bottom };
    }
    const top = canvas.top + Number.parseFloat(style.top || '0');
    return { left, right:left + width, top, bottom:top + height };
  }

  destroy():void {
    this.wrapper?.unmount();
    this.shell.remove();
    Element.prototype.getBoundingClientRect = this.originalBounding;
    Object.defineProperty(window, 'innerWidth', { configurable:true, value:this.originalViewport.width });
    Object.defineProperty(window, 'innerHeight', { configurable:true, value:this.originalViewport.height });
    this.shim.restore();
    vi.restoreAllMocks();
  }
}

const intersects = (a:Box, b:Box):boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

const SOURCE = 'First line of the plan\n\nSecond line of the plan\n\nThird line of the plan\n';

const WIDTHS:Array<{ name:string; layout:PageLayout }> = [
  { name:'1440px desktop', layout:{ viewportWidth:1440, viewportHeight:900, canvasTop:96, proseInset:96 } },
  { name:'390px phone', layout:{ viewportWidth:390, viewportHeight:844, canvasTop:72, proseInset:16 } },
];

const LINES = [
  { name:'line 1', text:'First line' },
  { name:'line 2', text:'Second line' },
];

describe('Selection bubble and link editor placement · never cover the selected text', () => {
  const fixtures:OverlayPlacementFixture[] = [];
  const area = (layout:PageLayout) => {
    const fixture = new OverlayPlacementFixture(new PageLayoutModel(layout)).mount(SOURCE);
    fixtures.push(fixture);
    return fixture;
  };
  afterEach(() => fixtures.splice(0).forEach(fixture => fixture.destroy()));

  for (const width of WIDTHS) {
    for (const line of LINES) {
      // risk: data integrity — a bubble drawn over the selection hides what the user is about to format and steals clicks meant for the text.
      it(`${ width.name} · ${ line.name }: the bubble sits fully above or fully below the selection`, async() => {
        const editor = area(width.layout);
        const selection = await editor.select(line.text);
        const bubble = editor.bubble();

        expect(bubble).not.toBeNull();
        const above = bubble!.bottom <= selection.top, below = bubble!.top >= selection.bottom;
        expect(above || below, `bubble ${ JSON.stringify(bubble) } vs selection ${ JSON.stringify(selection) }`).toBe(true);
        expect(intersects(bubble!, selection)).toBe(false);
        expect(bubble!.top).toBeGreaterThanOrEqual(0);
        expect(bubble!.left).toBeGreaterThanOrEqual(0);
        expect(bubble!.right).toBeLessThanOrEqual(width.layout.viewportWidth);
      });

      // risk: data integrity — the link editor must not cover the selection it links or the bubble the user just clicked.
      it(`${ width.name} · ${ line.name }: the link editor clears both the selection and the bubble`, async() => {
        const editor = area(width.layout);
        const selection = await editor.select(line.text);
        const bubble = editor.bubble();
        await editor.openLinkEditor();
        const link = editor.linkEditor();

        expect(link).not.toBeNull();
        expect(intersects(link!, selection), `link ${ JSON.stringify(link) } vs selection ${ JSON.stringify(selection) }`).toBe(false);
        if (link!.top >= selection.bottom && bubble && bubble.top >= selection.bottom) {
          expect(link!.top).toBeGreaterThanOrEqual(bubble.bottom);
        }
        if (bubble) expect(intersects(link!, bubble), `link ${ JSON.stringify(link) } vs bubble ${ JSON.stringify(bubble) }`).toBe(false);
        expect(link!.top).toBeGreaterThanOrEqual(0);
        expect(link!.bottom).toBeLessThanOrEqual(width.layout.viewportHeight);
      });
    }

    // risk: data integrity — with under 160px below the selection the link editor must open above it, whole and on screen.
    it(`${ width.name }: the link editor flips above the selection when room below is under its 160px floor`, async() => {
      const canvasTop = 300, viewportHeight = canvasTop + 4 + 2 * (LINE_HEIGHT + LINE_GAP) + LINE_HEIGHT + 120;
      const editor = area({ ...width.layout, canvasTop, viewportHeight });
      const selection = await editor.select('Third line');
      expect(viewportHeight - selection.bottom).toBeLessThan(LINK_EDITOR_FLOOR);
      await editor.openLinkEditor();
      const link = editor.linkEditor();

      expect(link).not.toBeNull();
      expect(link!.bottom - link!.top).toBeGreaterThanOrEqual(LINK_EDITOR_FLOOR);
      expect(link!.bottom, `link ${ JSON.stringify(link) } vs selection ${ JSON.stringify(selection) }`).toBeLessThanOrEqual(selection.top);
      expect(intersects(link!, selection)).toBe(false);
      expect(link!.top).toBeGreaterThanOrEqual(0);
      expect(link!.bottom).toBeLessThanOrEqual(viewportHeight);
    });
  }
});
