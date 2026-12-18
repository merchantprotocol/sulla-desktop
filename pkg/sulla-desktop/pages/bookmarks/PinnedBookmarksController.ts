// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// PinnedBookmarksController — pure OOP controller for the "Pinned to Start Page" section,
// inline prompt-pill form, kind classification, reorder calculations, and IPC error formatting.

import type { BookmarkRecord } from '@pkg/agent/database/models/BrowserBookmarkModel';
import { SullaFileBookmarkLink } from '@pkg/shared/sullaFileBookmark';
import { SullaPromptBookmarkLink } from '@pkg/shared/sullaPromptBookmark';

export type BookmarkVisualKind = 'file' | 'prompt' | 'artifact' | 'url';

export type PromptPillDraftResult =
  | { ok: true; url: string; title: string }
  | { ok: false; error: string };

export interface BookmarkUndoRestoreInput {
  url:            string;
  title:          string;
  parentId:       string | null;
  pinned:         boolean;
  pinnedPosition: number | null;
}

export class PinnedBookmarksController {
  private static readonly IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+': (?:Error: )?/;
  private static readonly PROMPT_PREVIEW_PLACEHOLDER = 'sulla-prompt://…';

  /** Classify a bookmark record into its visual kind for icon selection. */
  classifyKind(record: Pick<BookmarkRecord, 'kind' | 'url'>): BookmarkVisualKind {
    if (record.kind === 'bookmark' && SullaFileBookmarkLink.isSullaFileUrl(record.url)) return 'file';
    if (record.kind === 'bookmark' && SullaPromptBookmarkLink.isPromptUrl(record.url)) return 'prompt';
    if (record.kind === 'bookmark' && Boolean(record.url?.startsWith('sulla-artifact:'))) return 'artifact';

    return 'url';
  }

  /** Folders and readonly live Docker rows can never be pinned (B1). */
  canPin(record: Pick<BookmarkRecord, 'kind'>, readonly = false): boolean {
    return !readonly && record.kind === 'bookmark';
  }

  /** Compute the next pinned id order when moving one item up (-1) or down (+1). */
  buildMoveOrder(pinnedIds: readonly string[], id: string, direction: -1 | 1): string[] | null {
    const index = pinnedIds.indexOf(id);
    const targetIndex = index + direction;
    if (index < 0 || targetIndex < 0 || targetIndex >= pinnedIds.length) return null;

    const next = [...pinnedIds];
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved);

    return next;
  }

  /** Compute the next pinned id order when dragging `sourceId` onto `targetId`. */
  buildDropOrder(pinnedIds: readonly string[], sourceId: string, targetId: string): string[] | null {
    if (!sourceId || !targetId || sourceId === targetId) return null;
    const fromIndex = pinnedIds.indexOf(sourceId);
    const toIndex = pinnedIds.indexOf(targetId);
    if (fromIndex < 0 || toIndex < 0) return null;

    const next = [...pinnedIds];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);

    return next;
  }

  /** Build a live, exception-safe `sulla-prompt://...` preview string as the user types. */
  buildPromptPreview(promptText: string): string {
    const trimmed = promptText.trim();
    if (!trimmed) return PinnedBookmarksController.PROMPT_PREVIEW_PLACEHOLDER;

    try {
      return `${ SullaPromptBookmarkLink.SCHEME }${ encodeURIComponent(trimmed) }`;
    } catch {
      return PinnedBookmarksController.PROMPT_PREVIEW_PLACEHOLDER;
    }
  }

  /** Validate prompt text, encode it as `sulla-prompt://`, and resolve optional pill title. */
  preparePromptPill(labelInput: string, promptInput: string): PromptPillDraftResult {
    const validated = SullaPromptBookmarkLink.validatePrompt(promptInput);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }

    const url = SullaPromptBookmarkLink.encode(validated.prompt);
    const cleanLabel = labelInput.replace(/\s+/g, ' ').trim();
    const title = cleanLabel || SullaPromptBookmarkLink.defaultTitle(url);

    return { ok: true, url, title };
  }

  /** Preserve pinned state and position when restoring a deleted bookmark via Undo. */
  buildUndoRestoreInput(record: BookmarkRecord, parentId: string | null): BookmarkUndoRestoreInput {
    return {
      url:            record.url ?? '',
      title:          record.title,
      parentId,
      pinned:         record.pinned,
      pinnedPosition: record.pinned ? record.pinnedPosition : null,
    };
  }

  /** Tooltip showing full title and URL so truncated rows remain inspectable. */
  tooltipFor(record: Pick<BookmarkRecord, 'title' | 'url'>): string {
    return record.url ? `${ record.title }\n${ record.url }` : record.title;
  }

  /** Strip Electron's IPC wrapper prefix from backend validation errors. */
  formatIpcError(err: unknown): string {
    let raw: string;
    if (err instanceof Error) {
      raw = err.message;
    } else if (typeof err === 'object' && err !== null && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
      raw = (err as { message: string }).message;
    } else {
      raw = String(err);
    }

    return raw.replace(PinnedBookmarksController.IPC_ERROR_PREFIX, '');
  }
}
