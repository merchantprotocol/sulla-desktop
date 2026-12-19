// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// SullaPromptBookmarkOpener — opens a `sulla-prompt://` bookmark by launching a new chat tab
// with the decoded prompt instead of navigating the web browser.

import type { BookmarkRecord } from '@pkg/agent/database/models/BrowserBookmarkModel';
import { SullaPromptBookmarkLink } from '@pkg/shared/sullaPromptBookmark';

export interface SullaPromptOpenRequest {
  mode:              'chat';
  initialPrompt:     string;
  initialPromptMode: 'new-chat';
}

/** Collaborators injected so prompt routing stays pure and testable without Vue or Electron. */
export interface SullaPromptOpenPorts {
  openChatPrompt(request: SullaPromptOpenRequest): Promise<void>;
}

export type SullaPromptOpenResult =
  | { handled: false }
  | { handled: true; ok: true }
  | { handled: true; ok: false; error: string };

export class SullaPromptBookmarkOpener {
  constructor(private readonly ports: SullaPromptOpenPorts) {}

  isPromptBookmark(record: Pick<BookmarkRecord, 'kind' | 'url'>): boolean {
    return record.kind === 'bookmark' && SullaPromptBookmarkLink.isPromptUrl(record.url);
  }

  async open(record: Pick<BookmarkRecord, 'kind' | 'url'>): Promise<SullaPromptOpenResult> {
    if (!this.isPromptBookmark(record)) {
      return { handled: false };
    }

    const parsed = SullaPromptBookmarkLink.parse(record.url ?? '');
    if (!parsed) {
      return {
        handled: true,
        ok:      false,
        error:   'This prompt bookmark is malformed and cannot be opened.',
      };
    }

    try {
      await this.ports.openChatPrompt({
        mode:              'chat',
        initialPrompt:     parsed.prompt,
        initialPromptMode: 'new-chat',
      });

      return { handled: true, ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      return {
        handled: true,
        ok:      false,
        error:   message || 'Could not launch this prompt bookmark.',
      };
    }
  }
}
