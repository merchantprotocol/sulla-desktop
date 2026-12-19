// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const builderSource = readFileSync('pkg/sulla-desktop/pages/files/editor/html-builder/html-builder.js', 'utf8');

function ensureSullaHtmlBuilder(): {
  mount: (host: HTMLElement, options: Record<string, unknown>) => { destroy: () => void };
  _test: Record<string, unknown>;
} {
  const win = window as unknown as { SullaHtmlBuilder?: any };
  if (!win.SullaHtmlBuilder) {
    // Load the plain browser IIFE bundle into jsdom's real window.
    (0, eval)(builderSource);
  }
  return win.SullaHtmlBuilder;
}

describe('SullaHtmlBuilder preview-first mount', () => {
  const mounted: Array<{ destroy: () => void; host: HTMLElement }> = [];

  afterEach(() => {
    while (mounted.length) {
      const entry = mounted.pop()!;
      entry.destroy();
      entry.host.remove();
    }
    localStorage.clear();
    vi.restoreAllMocks();
  });

  // Story: Opening an HTML file in the builder mounts preview-first silently without writing localStorage or showing a mount toast, while preserving lazy source loading and explicit editing
  // Asked: 2026-12-19 · Source: Desktop HTML Mockup Inline + Single-Pane Mirror spec (Epic PR #4343)
  // Catches: initial mount overwriting sulla.htmlEditor.editing in localStorage, firing a mount toast, inheriting saved source/workbench view, or eagerly calling onRequestEdit before Edit is clicked
  it.each(['source', 'workbench'] as const)(
    'mounts preview-first when localStorage has editing=1 and view=%s without writing localStorage or toasting, and preserves lazy onRequestEdit',
    async(savedView) => {
      const builder = ensureSullaHtmlBuilder();
      localStorage.setItem('sulla.htmlEditor.editing', '1');
      localStorage.setItem('sulla.htmlEditor.view', savedView);
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

      const host = document.createElement('div');
      document.body.appendChild(host);
      const onRequestEdit = vi.fn(async() => ({
        source:      '<!doctype html><html><body><h1>Loaded on Edit</h1></body></html>',
        savedSource: '<!doctype html><html><body><h1>Loaded on Edit</h1></body></html>',
      }));

      const api = builder.mount(host, {
        fileName:      'mockup.html',
        filePath:      'Projects/mockups/mockup.html',
        source:        '',
        previewUrl:    'sulla-files-preview://tok-1/mockup.html',
        readOnly:      false,
        onRequestEdit,
      });
      mounted.push({ destroy: () => api.destroy(), host });

      // Preview-first mount: editing is off, view stays in 'builder' (not savedView), no localStorage write, no toast, no lazy source fetch.
      const root = host.querySelector('.shb-root') as HTMLElement;
      expect(root.classList.contains('preview')).toBe(true);
      expect(root.dataset.v).not.toBe('source');
      expect(root.dataset.v).not.toBe('workbench');
      expect(setItemSpy).not.toHaveBeenCalledWith('sulla.htmlEditor.editing', expect.anything());
      expect(localStorage.getItem('sulla.htmlEditor.editing')).toBe('1');
      const toastEl = host.querySelector('#toast') as HTMLElement | null;
      expect(toastEl?.classList.contains('on') ?? false).toBe(false);
      expect(toastEl?.textContent?.trim() ?? '').toBe('');
      expect(onRequestEdit).not.toHaveBeenCalled();

      // Clicking Edit triggers lazy source load, switches to editing mode, persists localStorage, and shows the editing toast.
      const editTog = host.querySelector('#editTog') as HTMLButtonElement;
      editTog.click();
      await vi.waitFor(() => expect(root.classList.contains('preview')).toBe(false));

      expect(onRequestEdit).toHaveBeenCalledTimes(1);
      expect(setItemSpy).toHaveBeenCalledWith('sulla.htmlEditor.editing', '1');
      expect(toastEl?.textContent).toContain('Editing on');
    },
  );
});
