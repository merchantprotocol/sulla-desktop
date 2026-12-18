// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BookmarkRecord } from '@pkg/agent/database/models/BrowserBookmarkModel';
import { SullaFileBookmarkLink } from '@pkg/shared/sullaFileBookmark';
import { SullaPromptBookmarkLink } from '@pkg/shared/sullaPromptBookmark';

export type StartPagePillKind = 'file' | 'url' | 'artifact' | 'prompt';

export interface StartPagePill {
  readonly id:         string;
  readonly title:      string;
  readonly kind:       StartPagePillKind;
  readonly url?:       string;
  readonly prompt?:    string;
  readonly tooltip:    string;
  readonly isFallback: boolean;
}

/**
 * Resolves pinned bookmark records into renderable chat start-page pills,
 * defending against disallowed schemes/folders and falling back to the four
 * default starter prompts when no valid pinned bookmarks exist.
 */
export class StartPagePillResolver {
  static readonly DEFAULT_FALLBACK_PROMPTS: readonly string[] = Object.freeze([
    "What's on my calendar today?",
    'Summarize my unread emails',
    'Help me draft an email',
    'What should I focus on today?',
  ]);

  private static readonly ALLOWED_WEB_PROTOCOLS: ReadonlySet<string> = new Set([
    'http:',
    'https:',
    'file:',
  ]);

  static extractArtifactId(url: string): string {
    try {
      const parsed = new URL(url.trim());
      if (parsed.protocol !== 'sulla-artifact:') return '';

      return decodeURIComponent(parsed.hostname || parsed.pathname.replace(/^\//, '')).trim();
    } catch {
      return '';
    }
  }

  static isAllowedWebUrl(url: string): boolean {
    try {
      const parsed = new URL(url.trim());

      return StartPagePillResolver.ALLOWED_WEB_PROTOCOLS.has(parsed.protocol);
    } catch {
      return false;
    }
  }

  resolve(pinnedBookmarks: readonly BookmarkRecord[]): StartPagePill[] {
    if (!Array.isArray(pinnedBookmarks) || pinnedBookmarks.length === 0) {
      return this.fallbackPills();
    }

    const ordered = pinnedBookmarks
      .filter(record => record && record.kind === 'bookmark' && record.pinned === true)
      .slice()
      .sort((a, b) => this.comparePinnedOrder(a, b));

    const resolved: StartPagePill[] = [];
    for (const record of ordered) {
      const pill = this.toPill(record);
      if (pill) resolved.push(pill);
    }

    return resolved.length > 0 ? resolved : this.fallbackPills();
  }

  fallbackPills(): StartPagePill[] {
    return StartPagePillResolver.DEFAULT_FALLBACK_PROMPTS.map((prompt, index) => ({
      id:         `fallback-${ index + 1 }`,
      title:      prompt,
      kind:       'prompt',
      prompt,
      tooltip:    prompt,
      isFallback: true,
    }));
  }

  private toPill(record: BookmarkRecord): StartPagePill | null {
    const rawUrl = typeof record.url === 'string' ? record.url.trim() : '';
    if (!rawUrl) return null;

    const rawTitle = typeof record.title === 'string' ? record.title.trim() : '';

    if (SullaPromptBookmarkLink.isPromptUrl(rawUrl)) {
      const parsed = SullaPromptBookmarkLink.parse(rawUrl);
      if (!parsed) return null;

      const title = rawTitle || SullaPromptBookmarkLink.defaultTitle(rawUrl);
      const tooltip = title === parsed.prompt ? title : `${ title } — ${ parsed.prompt }`;

      return {
        id:         record.id,
        title,
        kind:       'prompt',
        url:        rawUrl,
        prompt:     parsed.prompt,
        tooltip,
        isFallback: false,
      };
    }

    if (SullaFileBookmarkLink.isSullaFileUrl(rawUrl)) {
      const target = SullaFileBookmarkLink.parse(rawUrl);
      if (!target) return null;

      const title = rawTitle || target.name || target.path;
      const tooltip = title === target.path ? title : `${ title } — ${ target.path }`;

      return {
        id:         record.id,
        title,
        kind:       'file',
        url:        rawUrl,
        tooltip,
        isFallback: false,
      };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return null;
    }

    if (parsedUrl.protocol === 'sulla-artifact:') {
      const artifactId = StartPagePillResolver.extractArtifactId(rawUrl);
      if (!artifactId) return null;

      const title = rawTitle || artifactId;

      return {
        id:         record.id,
        title,
        kind:       'artifact',
        url:        rawUrl,
        tooltip:    `${ title } — ${ rawUrl }`,
        isFallback: false,
      };
    }

    if (StartPagePillResolver.ALLOWED_WEB_PROTOCOLS.has(parsedUrl.protocol)) {
      const normalizedUrl = parsedUrl.toString();
      const title = rawTitle || parsedUrl.hostname || normalizedUrl;

      return {
        id:         record.id,
        title,
        kind:       'url',
        url:        normalizedUrl,
        tooltip:    `${ title } — ${ normalizedUrl }`,
        isFallback: false,
      };
    }

    return null;
  }

  private comparePinnedOrder(a: BookmarkRecord, b: BookmarkRecord): number {
    const posA = a.pinnedPosition;
    const posB = b.pinnedPosition;
    const hasA = typeof posA === 'number' && Number.isFinite(posA);
    const hasB = typeof posB === 'number' && Number.isFinite(posB);

    if (hasA && hasB && posA !== posB) return posA - posB;
    if (hasA && !hasB) return -1;
    if (!hasA && hasB) return 1;

    return String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''));
  }
}
