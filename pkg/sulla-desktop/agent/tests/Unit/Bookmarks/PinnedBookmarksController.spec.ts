// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import type { BookmarkRecord } from '@pkg/agent/database/models/BrowserBookmarkModel';
import { PinnedBookmarksController } from '@pkg/pages/bookmarks/PinnedBookmarksController';

function bookmark(overrides: Partial<BookmarkRecord> = {}): BookmarkRecord {
  return {
    id:             'bm-1',
    parent_id:      null,
    kind:           'bookmark',
    title:          'Morning Dashboard',
    url:            'sulla-file://file_dash1?path=Dashboards%2Fmorning.html&name=morning.html',
    favicon:        null,
    position:       0,
    pinned:         true,
    pinnedPosition: 0,
    created_at:     '2026-12-17T10:00:00.000Z',
    updated_at:     '2026-12-17T10:00:00.000Z',
    ...overrides,
  };
}

describe('PinnedBookmarksController', () => {
  const controller = new PinnedBookmarksController();

  // Story: Users see distinct icons for file, prompt, artifact, and web pinned bookmarks so they know what each pill opens
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md (A2, decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: misclassifying a pinned bookmark kind so the wrong icon renders in BookmarksPane
  it('classifies file, prompt, artifact, and web bookmark kinds accurately', () => {
    expect(controller.classifyKind({
      kind: 'bookmark',
      url:  'sulla-file://file_1?path=Dashboards%2Fdaily.html&name=daily.html',
    })).toBe('file');
    expect(controller.classifyKind({
      kind: 'bookmark',
      url:  'sulla-prompt://Summarize%20today',
    })).toBe('prompt');
    expect(controller.classifyKind({
      kind: 'bookmark',
      url:  'sulla-artifact://art_42',
    })).toBe('artifact');
    expect(controller.classifyKind({
      kind: 'bookmark',
      url:  'https://sulladesktop.com/docs',
    })).toBe('url');
    expect(controller.classifyKind({
      kind: 'folder',
      url:  null,
    })).toBe('url');
  });

  // Story: Users cannot pin bookmark folders or readonly live Docker rows so invalid items never corrupt pinned pills
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (B1)
  // Catches: allowing folders or readonly rows to expose pin actions
  it('allows pinning normal bookmarks and rejects folders and readonly rows', () => {
    expect(controller.canPin({ kind: 'bookmark' }, false)).toBe(true);
    expect(controller.canPin({ kind: 'bookmark' }, true)).toBe(false);
    expect(controller.canPin({ kind: 'folder' }, false)).toBe(false);
    expect(controller.canPin({ kind: 'folder' }, true)).toBe(false);
  });

  // Story: Users can reorder pinned bookmarks up and down so start-page pills stay in their chosen order
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A6)
  // Catches: broken move-up/move-down math, out-of-bounds swaps, or mutating the caller array
  it('computes up/down move orders without mutating input and rejects boundary moves', () => {
    const ids = ['a', 'b', 'c'];

    expect(controller.buildMoveOrder(ids, 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(controller.buildMoveOrder(ids, 'b', 1)).toEqual(['a', 'c', 'b']);
    expect(controller.buildMoveOrder(ids, 'a', -1)).toBeNull();
    expect(controller.buildMoveOrder(ids, 'c', 1)).toBeNull();
    expect(controller.buildMoveOrder(ids, 'missing', 1)).toBeNull();
    expect(ids).toEqual(['a', 'b', 'c']);
  });

  // Story: Users can drag and drop pinned bookmarks to reorder them cleanly
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A6)
  // Catches: drag-and-drop shifting items to the wrong index or allowing no-op/unknown drops
  it('computes forward and backward drag-drop orders and ignores no-op or unknown drops', () => {
    const ids = ['a', 'b', 'c', 'd'];

    expect(controller.buildDropOrder(ids, 'a', 'c')).toEqual(['b', 'c', 'a', 'd']);
    expect(controller.buildDropOrder(ids, 'd', 'b')).toEqual(['a', 'd', 'b', 'c']);
    expect(controller.buildDropOrder(ids, 'b', 'b')).toBeNull();
    expect(controller.buildDropOrder(ids, '', 'b')).toBeNull();
    expect(controller.buildDropOrder(ids, 'missing', 'b')).toBeNull();
    expect(controller.buildDropOrder(ids, 'a', 'missing')).toBeNull();
    expect(ids).toEqual(['a', 'b', 'c', 'd']);
  });

  // Story: Users creating a prompt pill see a safe encoded preview and get validated sulla-prompt:// bookmarks
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md (A5, B1, B2)
  // Catches: empty/malformed prompts passing validation, broken encoding of emoji/special characters, or uncaught URIError
  it('validates and encodes prompt pill drafts including emoji and rejects empty or malformed prompts', () => {
    expect(controller.buildPromptPreview('   ')).toBe('sulla-prompt://…');
    expect(controller.buildPromptPreview('  Plan 🚀 Q4 & review? ')).toBe(
      `sulla-prompt://${ encodeURIComponent('Plan 🚀 Q4 & review?') }`,
    );
    expect(controller.buildPromptPreview('\uD800')).toBe('sulla-prompt://…');

    const withLabel = controller.preparePromptPill('  Daily   Standup 🚀 ', 'Summarize blockers & PRs');
    expect(withLabel).toEqual({
      ok:    true,
      url:   `sulla-prompt://${ encodeURIComponent('Summarize blockers & PRs') }`,
      title: 'Daily Standup 🚀',
    });

    const fallbackTitle = controller.preparePromptPill('   ', 'What needs attention today?');
    expect(fallbackTitle).toEqual({
      ok:    true,
      url:   `sulla-prompt://${ encodeURIComponent('What needs attention today?') }`,
      title: 'What needs attention today?',
    });

    expect(controller.preparePromptPill('Empty', '   ').ok).toBe(false);
    expect(controller.preparePromptPill('Control', 'hello\u0000world').ok).toBe(false);
    expect(controller.preparePromptPill('Surrogate', 'bad \uD800 surrogate').ok).toBe(false);
    expect(controller.preparePromptPill('Oversized', 'x'.repeat(2001)).ok).toBe(false);
  });

  // Story: Undoing a deleted pinned bookmark restores its pinned state and exact pinned position
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A7)
  // Catches: undo dropping pinned=true or losing pinnedPosition after deleting a pinned bookmark
  it('preserves pinned state and pinnedPosition in undo restore payload', () => {
    const pinnedRecord = bookmark({ id: 'bm-pin', pinned: true, pinnedPosition: 3.5, parent_id: 'folder-1' });
    expect(controller.buildUndoRestoreInput(pinnedRecord, 'folder-1')).toEqual({
      url:            pinnedRecord.url,
      title:          pinnedRecord.title,
      parentId:       'folder-1',
      pinned:         true,
      pinnedPosition: 3.5,
    });

    const unpinnedRecord = bookmark({ id: 'bm-unpin', pinned: false, pinnedPosition: 2 });
    expect(controller.buildUndoRestoreInput(unpinnedRecord, null)).toEqual({
      url:            unpinnedRecord.url,
      title:          unpinnedRecord.title,
      parentId:       null,
      pinned:         false,
      pinnedPosition: null,
    });
  });

  // Story: Long bookmark titles remain inspectable via tooltip and IPC validation errors surface cleanly without Electron noise
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (B1, B2)
  // Catches: truncated titles losing full hover context or raw Electron IPC wrapper prefixes leaking into UI alerts
  it('formats tooltips for long titles and strips Electron IPC error prefixes', () => {
    const longTitle = `📊 ${ 'Revenue Dashboard '.repeat(14) }`.trim();
    const url = 'https://example.com/dashboard';
    expect(controller.tooltipFor({ title: longTitle, url })).toBe(`${ longTitle }\n${ url }`);
    expect(controller.tooltipFor({ title: 'Work Folder', url: null })).toBe('Work Folder');

    expect(controller.formatIpcError(
      new Error("Error invoking remote method 'bookmarks:update': Error: Folders cannot be pinned"),
    )).toBe('Folders cannot be pinned');
    expect(controller.formatIpcError({
      message: "Error invoking remote method 'bookmarks:create': Bookmark URL scheme javascript: is not allowed",
    })).toBe('Bookmark URL scheme javascript: is not allowed');
    expect(controller.formatIpcError('Plain failure')).toBe('Plain failure');
  });
});
