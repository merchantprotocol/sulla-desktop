// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// risk: data integrity and code execution — only safe schemes may be stored as bookmark URLs.
import { describe, expect, it } from 'vitest';

import { normalizeBookmarkUrl } from '@pkg/agent/database/models/BrowserBookmarkModel';

describe('normalizeBookmarkUrl with sulla-file references', () => {
  it('accepts a sulla-file reference with a valid id and returns it unchanged', () => {
    const url = 'sulla-file://file_abc-123?path=Mentors%2Fmain.html&name=main.html';

    expect(normalizeBookmarkUrl(`  ${ url }  `)).toBe(url);
  });

  it.each([
    'sulla-file://bad.id?path=x.md',
    'sulla-file://bad/id?path=x.md',
    'sulla-file://abc?name=x.md',
  ])('rejects a malformed sulla-file reference: %s', url => {
    expect(() => normalizeBookmarkUrl(url)).toThrow('Bookmark URL is invalid');
  });

  it('keeps the existing scheme rules for other URLs', () => {
    expect(normalizeBookmarkUrl('https://example.com/a')).toBe('https://example.com/a');
    expect(normalizeBookmarkUrl('sulla-artifact://art_1')).toBe('sulla-artifact://art_1');
    expect(() => normalizeBookmarkUrl('javascript:alert(1)')).toThrow('not allowed');
    expect(() => normalizeBookmarkUrl('data:text/html,hi')).toThrow('not allowed');
  });

  // Story: Jonathon can bookmark valid UTF-8 and emoji prompts with sulla-prompt:// while malformed or script-injection URLs are rejected
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A5, B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: normalizeBookmarkUrl rejecting valid sulla-prompt:// pills or letting empty/malformed/script URLs into browser_bookmarks
  it('accepts and canonicalizes valid sulla-prompt:// URLs including UTF-8 and emoji', () => {
    const raw = '  SULLA-PROMPT://%20Summarize%20Q4%20%F0%9F%9A%80%20%26%20draft%20reply%20  ';

    expect(normalizeBookmarkUrl(raw)).toBe('sulla-prompt://Summarize%20Q4%20%F0%9F%9A%80%20%26%20draft%20reply');
  });

  // Story: Invalid sulla-prompt:// payloads and unsafe URL schemes are rejected cleanly without corrupting bookmarks
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: empty, whitespace-only, malformed percent-encoded, control-char, or javascript:/data: URLs bypassing bookmark validation
  it.each([
    'sulla-prompt://',
    'sulla-prompt://%20%0A%09',
    'sulla-prompt://%ZZinvalid',
    'sulla-prompt://hello%00world',
    `sulla-prompt://${ 'a'.repeat(2001) }`,
    'javascript:void(0)',
    'JAVASCRIPT:alert(document.cookie)',
    'data:text/html,<script>alert(1)</script>',
  ])('rejects malformed prompt or injection bookmark URL: %s', url => {
    expect(() => normalizeBookmarkUrl(url)).toThrow();
  });
});
