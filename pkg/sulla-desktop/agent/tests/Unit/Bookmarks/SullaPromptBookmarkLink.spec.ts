// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { SullaPromptBookmarkLink } from '@pkg/shared/sullaPromptBookmark';

describe('SullaPromptBookmarkLink', () => {
  // Story: Jonathon can save and launch UTF-8, emoji, multiline, and punctuated prompts as sulla-prompt:// pills without losing characters
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A5, B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: broken UTF-8/emoji encoding, lost punctuation or newlines, or case-sensitive scheme detection
  it('encodes, decodes, normalizes, and parses UTF-8, emoji, punctuation, and multiline prompts cleanly', () => {
    const prompt = 'Summarize Q4 revenue 🚀 & draft reply?\n\t• Check #sales / 100% metrics (日本語)';
    const encoded = SullaPromptBookmarkLink.encode(`  ${ prompt }  `);

    expect(encoded.startsWith('sulla-prompt://')).toBe(true);
    expect(SullaPromptBookmarkLink.isPromptUrl(encoded)).toBe(true);
    expect(SullaPromptBookmarkLink.isPromptUrl(`  SULLA-PROMPT://${ encoded.slice('sulla-prompt://'.length) }  `)).toBe(true);
    expect(SullaPromptBookmarkLink.isPromptUrl('https://example.com')).toBe(false);
    expect(SullaPromptBookmarkLink.isPromptUrl(null)).toBe(false);

    expect(SullaPromptBookmarkLink.decode(encoded)).toBe(prompt);
    expect(SullaPromptBookmarkLink.parse(encoded)).toEqual({ prompt });
    expect(SullaPromptBookmarkLink.isValid(encoded)).toBe(true);
    expect(SullaPromptBookmarkLink.normalize(`  SULLA-PROMPT://${ encoded.slice('sulla-prompt://'.length) }  `)).toBe(encoded);
  });

  // Story: Saved prompt pills enforce length caps on both raw text and percent-encoded URL length so oversized payloads cannot bloat bookmarks
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A5, B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: prompts exceeding 2000 chars or multi-byte UTF-8 prompts whose encoded URL exceeds 4096 chars slipping past validation
  it('enforces both the 2000-char prompt limit and the 4096-char encoded URL limit', () => {
    const atLimit = 'a'.repeat(SullaPromptBookmarkLink.MAX_PROMPT_CHARS);
    const encodedAtLimit = SullaPromptBookmarkLink.encode(atLimit);
    expect(SullaPromptBookmarkLink.decode(encodedAtLimit)).toBe(atLimit);

    const overPromptLimit = 'a'.repeat(SullaPromptBookmarkLink.MAX_PROMPT_CHARS + 1);
    expect(SullaPromptBookmarkLink.validatePrompt(overPromptLimit)).toMatchObject({ ok: false });
    expect(() => SullaPromptBookmarkLink.encode(overPromptLimit)).toThrow('maximum length');

    // Each 🚀 is 2 UTF-16 code units and encodes to 12 ASCII characters (%F0%9F%9A%80).
    // 350 emoji = 700 code units (< 2000) but 15 + 4200 = 4215 > 4096 encoded URL chars.
    const emojiOverUrlCap = '🚀'.repeat(350);
    expect(emojiOverUrlCap.length).toBeLessThan(SullaPromptBookmarkLink.MAX_PROMPT_CHARS);
    expect(SullaPromptBookmarkLink.validatePrompt(emojiOverUrlCap)).toMatchObject({ ok: false });
    expect(() => SullaPromptBookmarkLink.encode(emojiOverUrlCap)).toThrow('maximum length');

    const rawOverUrlCap = `sulla-prompt://${ 'a'.repeat(SullaPromptBookmarkLink.MAX_URL_CHARS) }`;
    expect(() => SullaPromptBookmarkLink.decode(rawOverUrlCap)).toThrow('maximum length');
    expect(SullaPromptBookmarkLink.parse(rawOverUrlCap)).toBeNull();
  });

  // Story: Empty, whitespace-only, malformed, control-character, or wrong-scheme prompt links are rejected cleanly
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: empty prompt pills, broken percent-encoding, C0/DEL control characters, lone surrogates, or javascript:/data: schemes being accepted
  it('rejects empty, whitespace, malformed percent-encoding, disallowed control chars, lone surrogates, and non-prompt schemes', () => {
    for (const invalidPrompt of ['', '   \n\t\r  ', 'bad\x00null', 'bell\x07char', 'del\x7fchar', '\uD800']) {
      expect(SullaPromptBookmarkLink.validatePrompt(invalidPrompt).ok, JSON.stringify(invalidPrompt)).toBe(false);
      expect(() => SullaPromptBookmarkLink.encode(invalidPrompt)).toThrow();
    }

    for (const invalidUrl of [
      'sulla-prompt://',
      'sulla-prompt://   ',
      'sulla-prompt://%20%0A%09',
      'sulla-prompt://%ZZ',
      'sulla-prompt://%E0%A4%A',
      'sulla-prompt://hello%00world',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://example.com',
    ]) {
      expect(SullaPromptBookmarkLink.isValid(invalidUrl), invalidUrl).toBe(false);
      expect(SullaPromptBookmarkLink.parse(invalidUrl), invalidUrl).toBeNull();
      expect(() => SullaPromptBookmarkLink.decode(invalidUrl), invalidUrl).toThrow();
    }
  });

  // Story: Prompt bookmarks without an explicit title get a concise single-line default title capped at 80 characters
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A5, B2; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: untitled prompt pills rendering raw percent-encoding, newlines, or unbounded titles
  it('derives a collapsed, 80-char bounded default title from a prompt URL', () => {
    const shortUrl = SullaPromptBookmarkLink.encode('Review\n  my   open\tPRs');
    expect(SullaPromptBookmarkLink.defaultTitle(shortUrl)).toBe('Review my open PRs');

    const longUrl = SullaPromptBookmarkLink.encode('word '.repeat(40));
    const title = SullaPromptBookmarkLink.defaultTitle(longUrl);
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title.endsWith('…')).toBe(true);
  });
});
