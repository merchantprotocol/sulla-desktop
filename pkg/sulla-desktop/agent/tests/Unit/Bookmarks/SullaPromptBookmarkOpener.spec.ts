// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import {
  SullaPromptBookmarkOpener,
  type SullaPromptOpenPorts,
} from '@pkg/pages/bookmarks/SullaPromptBookmarkOpener';

function createPorts(impl?: SullaPromptOpenPorts['openChatPrompt']): SullaPromptOpenPorts & {
  openChatPrompt: ReturnType<typeof vi.fn<SullaPromptOpenPorts['openChatPrompt']>>;
} {
  return {
    openChatPrompt: vi.fn<SullaPromptOpenPorts['openChatPrompt']>(impl ?? (async() => undefined)),
  };
}

describe('SullaPromptBookmarkOpener', () => {
  // Story: Clicking a sulla-prompt:// bookmark in BookmarksPane sends the decoded prompt into a new chat instead of a web tab
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md (A5, decision 40ab7f7c-c61f-44a4-8b25-d56b9933fabb)
  // Catches: prompt bookmarks failing to decode UTF-8/emoji text or failing to route to chat mode
  it('decodes valid sulla-prompt:// bookmarks and routes them to chat in new-chat mode', async() => {
    const ports = createPorts();
    const opener = new SullaPromptBookmarkOpener(ports);
    const prompt = 'Summarize 📬 unread emails & top 3 blockers?';

    const result = await opener.open({
      kind: 'bookmark',
      url:  `sulla-prompt://${ encodeURIComponent(prompt) }`,
    });

    expect(result).toEqual({ handled: true, ok: true });
    expect(ports.openChatPrompt).toHaveBeenCalledTimes(1);
    expect(ports.openChatPrompt).toHaveBeenCalledWith({
      mode:              'chat',
      initialPrompt:     prompt,
      initialPromptMode: 'new-chat',
    });
  });

  // Story: Non-prompt bookmarks, folders, and disallowed schemes are ignored by the prompt opener
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (B1)
  // Catches: intercepting folders, web URLs, file bookmarks, or javascript:/data: payloads as prompt bookmarks
  it.each([
    { label: 'folder with prompt url', record: { kind: 'folder' as const, url: 'sulla-prompt://hello' } },
    { label: 'https url', record: { kind: 'bookmark' as const, url: 'https://example.com' } },
    { label: 'sulla-file url', record: { kind: 'bookmark' as const, url: 'sulla-file://file_1?path=a.html' } },
    { label: 'javascript scheme', record: { kind: 'bookmark' as const, url: 'javascript:alert(1)' } },
    { label: 'data scheme', record: { kind: 'bookmark' as const, url: 'data:text/html,<script>alert(1)</script>' } },
    { label: 'null url', record: { kind: 'bookmark' as const, url: null } },
  ])('returns handled: false without opening chat for $label', async({ record }) => {
    const ports = createPorts();
    const opener = new SullaPromptBookmarkOpener(ports);

    expect(opener.isPromptBookmark(record)).toBe(false);
    expect(await opener.open(record)).toEqual({ handled: false });
    expect(ports.openChatPrompt).not.toHaveBeenCalled();
  });

  // Story: Malformed sulla-prompt:// URLs fail cleanly with a user-facing error instead of crashing or opening an empty chat
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md (B1 break-it charter)
  // Catches: malformed percent-encoding, empty prompts, control chars, or oversized prompts launching broken chats or throwing uncaught errors
  it.each([
    'sulla-prompt://',
    'sulla-prompt://%20%20',
    'sulla-prompt://%E0%A4%A',
    'sulla-prompt://hello%00world',
    `sulla-prompt://${ encodeURIComponent('a'.repeat(2001)) }`,
  ])('rejects malformed prompt bookmark cleanly: %s', async(url) => {
    const ports = createPorts();
    const opener = new SullaPromptBookmarkOpener(ports);

    const result = await opener.open({ kind: 'bookmark', url });

    expect(result.handled).toBe(true);
    expect(result.handled && result.ok).toBe(false);
    if (result.handled && !result.ok) {
      expect(result.error).toContain('malformed');
    }
    expect(ports.openChatPrompt).not.toHaveBeenCalled();
  });

  // Story: Tab launch failures when opening a prompt bookmark surface an error result instead of an unhandled rejection
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md (A5)
  // Catches: unhandled promise rejections when openWorkspaceTab rejects
  it('surfaces openChatPrompt failures as handled error results', async() => {
    const ports = createPorts(async() => {
      throw new Error('Window tab bridge unavailable');
    });
    const opener = new SullaPromptBookmarkOpener(ports);

    const result = await opener.open({
      kind: 'bookmark',
      url:  'sulla-prompt://Check%20calendar',
    });

    expect(result).toEqual({
      handled: true,
      ok:      false,
      error:   'Window tab bridge unavailable',
    });
  });
});
