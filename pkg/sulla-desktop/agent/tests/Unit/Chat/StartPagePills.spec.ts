// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BookmarkRecord } from '@pkg/agent/database/models/BrowserBookmarkModel';
import EmptyState from '@pkg/pages/chat/components/empty/EmptyState.vue';
import {
  StartPagePillActionRouter,
  type StartPagePillActionPorts,
} from '@pkg/pages/chat/components/empty/StartPagePillActionRouter';
import {
  StartPagePillResolver,
  type StartPagePill,
} from '@pkg/pages/chat/components/empty/StartPagePillResolver';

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

function createActionPorts(): StartPagePillActionPorts & {
  sendPrompt:           ReturnType<typeof vi.fn<StartPagePillActionPorts['sendPrompt']>>;
  openWorkspaceTab:     ReturnType<typeof vi.fn<StartPagePillActionPorts['openWorkspaceTab']>>;
  canOpenInEditor:      ReturnType<typeof vi.fn<StartPagePillActionPorts['canOpenInEditor']>>;
  openWithFilesHandler: ReturnType<typeof vi.fn<StartPagePillActionPorts['openWithFilesHandler']>>;
} {
  return {
    sendPrompt:           vi.fn<StartPagePillActionPorts['sendPrompt']>(),
    openWorkspaceTab:     vi.fn<StartPagePillActionPorts['openWorkspaceTab']>(async() => undefined),
    canOpenInEditor:      vi.fn<StartPagePillActionPorts['canOpenInEditor']>(path => /\.(html|md)$/i.test(path)),
    openWithFilesHandler: vi.fn<StartPagePillActionPorts['openWithFilesHandler']>(async() => undefined),
    now:                  () => 1766000000123,
  };
}

const mounted: VueWrapper[] = [];
function mountEmptyState(pills: readonly StartPagePill[]): VueWrapper {
  const wrapper = mount(EmptyState, { props: { pills } });
  mounted.push(wrapper);

  return wrapper;
}

afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount());
});

describe('StartPagePillResolver, StartPagePillActionRouter, and EmptyState', () => {
  const resolver = new StartPagePillResolver();

  // Story: When 0 bookmarks are pinned, the chat start page displays the 4 default prompt pills and clicking one sends it in the current chat
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A1)
  // Catches: empty or non-array bookmark state breaking fresh installs or failing to send a clicked default prompt
  it('falls back to the 4 default prompt pills when 0 bookmarks are pinned or input is non-array', async() => {
    const expectedPrompts = [
      "What's on my calendar today?",
      'Summarize my unread emails',
      'Help me draft an email',
      'What should I focus on today?',
    ];

    const fromEmpty = resolver.resolve([]);
    const fromNonArray = resolver.resolve(null as unknown as BookmarkRecord[]);
    const fromUnpinnedOnly = resolver.resolve([bookmark({ pinned: false })]);

    for (const list of [fromEmpty, fromNonArray, fromUnpinnedOnly]) {
      expect(list).toHaveLength(4);
      expect(list.map(p => p.title)).toEqual(expectedPrompts);
      expect(list.every(p => p.isFallback && p.kind === 'prompt')).toBe(true);
    }

    const wrapper = mountEmptyState(fromEmpty);
    const buttons = wrapper.findAll('button');
    expect(buttons).toHaveLength(4);
    expect(buttons.map(btn => btn.text().trim())).toEqual(expectedPrompts);
    expect(buttons.every(btn => btn.attributes('data-fallback') === 'true')).toBe(true);
    expect(buttons.every(btn => btn.attributes('data-kind') === 'prompt')).toBe(true);
    expect(wrapper.findAll('.sug-ext')).toHaveLength(0);

    await buttons[1].trigger('click');
    const picked = wrapper.emitted('pick')?.[0]?.[0] as StartPagePill;
    expect(picked.prompt).toBe('Summarize my unread emails');

    const ports = createActionPorts();
    const router = new StartPagePillActionRouter(ports);
    expect(await router.handle(picked)).toBe(true);
    expect(ports.sendPrompt).toHaveBeenCalledWith('Summarize my unread emails');
    expect(ports.openWorkspaceTab).not.toHaveBeenCalled();
  });

  // Story: Pinned bookmarks appear ordered by pinnedPosition with distinct kind classification and live updates
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A2)
  // Catches: misordered start-page pills, wrong kind classification, or stale pill rendering on reactive updates
  it('orders pinned bookmarks by pinnedPosition, classifies all 4 kinds, and updates EmptyState reactively', async() => {
    const records: BookmarkRecord[] = [
      bookmark({
        id:             'bm-prompt',
        title:          'Standup Brief',
        url:            'sulla-prompt://Draft%20standup',
        pinnedPosition: 3,
      }),
      bookmark({
        id:             'bm-file',
        title:          'Revenue Dashboard',
        url:            'sulla-file://file_rev?path=Dashboards%2Frev.html&name=rev.html',
        pinnedPosition: 0,
      }),
      bookmark({
        id:             'bm-artifact',
        title:          'Q4 Architecture',
        url:            'sulla-artifact://art_q4',
        pinnedPosition: 2,
      }),
      bookmark({
        id:             'bm-url',
        title:          'Docs',
        url:            'https://sulladesktop.com/docs',
        pinnedPosition: 1,
      }),
      bookmark({
        id:             'bm-null-pos',
        title:          'Unordered Pin',
        url:            'https://example.org',
        pinnedPosition: null,
        created_at:     '2026-12-17T12:00:00.000Z',
      }),
    ];

    const pills = resolver.resolve(records);
    expect(pills.map(p => ({ id: p.id, kind: p.kind, fallback: p.isFallback }))).toEqual([
      { id: 'bm-file', kind: 'file', fallback: false },
      { id: 'bm-url', kind: 'url', fallback: false },
      { id: 'bm-artifact', kind: 'artifact', fallback: false },
      { id: 'bm-prompt', kind: 'prompt', fallback: false },
      { id: 'bm-null-pos', kind: 'url', fallback: false },
    ]);

    const wrapper = mountEmptyState(pills);
    const buttons = wrapper.findAll('button');
    expect(buttons.map(b => b.attributes('data-kind'))).toEqual(['file', 'url', 'artifact', 'prompt', 'url']);
    // External-tab indicator appears on non-prompt pills only (4 of 5)
    expect(wrapper.findAll('.sug-ext')).toHaveLength(4);

    // Live reactive update: removing all pins restores the 4 fallback defaults
    await wrapper.setProps({ pills: resolver.resolve([]) });
    expect(wrapper.findAll('button')).toHaveLength(4);
    expect(wrapper.findAll('button').every(b => b.attributes('data-fallback') === 'true')).toBe(true);
  });

  // Story: Clicking a pinned Sulla Files dashboard pill opens it in a full-width document tab without sending a prompt in chat
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A3, decision 40ab7f7c-c61f-44a4-8b25-d56b9933fabb)
  // Catches: file pill accidentally sending chat prompt, omitting reloadNonce, or failing to delegate non-editor files
  it('routes pinned sulla-file:// pills to a full-width paper tab or files handler without touching chat', async() => {
    const [htmlPill, binaryPill] = resolver.resolve([
      bookmark({
        id:             'bm-html',
        title:          'Daily Ops',
        url:            'sulla-file://file_ops?path=Dashboards%2Fops.html&name=ops.html',
        pinnedPosition: 0,
      }),
      bookmark({
        id:             'bm-deck',
        title:          'Board Deck',
        url:            'sulla-file://file_deck?path=Docs%2Fboard.pptx&name=board.pptx',
        pinnedPosition: 1,
      }),
    ]);

    const ports = createActionPorts();
    const router = new StartPagePillActionRouter(ports);

    expect(await router.handle(htmlPill)).toBe(true);
    expect(ports.openWorkspaceTab).toHaveBeenCalledWith({
      mode:         'paper',
      documentFile: {
        fileId:      'file_ops',
        path:        'Dashboards/ops.html',
        reloadNonce: 1766000000123,
      },
    });
    expect(ports.sendPrompt).not.toHaveBeenCalled();
    expect(ports.openWithFilesHandler).not.toHaveBeenCalled();

    expect(await router.handle(binaryPill)).toBe(true);
    expect(ports.openWithFilesHandler).toHaveBeenCalledWith('file_deck');
    expect(ports.openWorkspaceTab).toHaveBeenCalledTimes(1);
    expect(ports.sendPrompt).not.toHaveBeenCalled();
  });

  // Story: Clicking a pinned web URL or artifact pill opens a full-width tab without touching chat; disallowed URLs fail cleanly
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A4, B1)
  // Catches: web/artifact pills sending chat messages, losing artifactId, or crashing on rejected URL schemes
  it('routes web and artifact pills to full-width tabs and rejects unsupported URLs cleanly', async() => {
    const [webPill, artifactPill] = resolver.resolve([
      bookmark({
        id:             'bm-web',
        title:          'Stirling PDF',
        url:            'http://localhost:30201/',
        pinnedPosition: 0,
      }),
      bookmark({
        id:             'bm-art',
        title:          'Release Notes',
        url:            'sulla-artifact://art_release_1',
        pinnedPosition: 1,
      }),
    ]);

    const ports = createActionPorts();
    const router = new StartPagePillActionRouter(ports);

    expect(await router.handle(webPill)).toBe(true);
    expect(ports.openWorkspaceTab).toHaveBeenNthCalledWith(1, {
      mode:  'browser',
      url:   'http://localhost:30201/',
      title: 'Stirling PDF',
    });

    expect(await router.handle(artifactPill)).toBe(true);
    expect(ports.openWorkspaceTab).toHaveBeenNthCalledWith(2, {
      mode:       'artifact',
      artifactId: 'art_release_1',
      title:      'Release Notes',
    });
    expect(ports.sendPrompt).not.toHaveBeenCalled();

    // Disallowed / malformed URLs passed directly to router are rejected cleanly without throwing
    const disallowedUrlPill: StartPagePill = {
      id:         'bad-js',
      title:      'Injected',
      kind:       'url',
      url:        'javascript:alert(1)',
      tooltip:    'Injected',
      isFallback: false,
    };
    const disallowedFtpPill: StartPagePill = {
      id:         'bad-ftp',
      title:      'FTP',
      kind:       'url',
      url:        'ftp://example.com/file',
      tooltip:    'FTP',
      isFallback: false,
    };
    const emptyArtifactPill: StartPagePill = {
      id:         'bad-art',
      title:      'Broken Artifact',
      kind:       'artifact',
      url:        'sulla-artifact://',
      tooltip:    'Broken Artifact',
      isFallback: false,
    };

    expect(await router.handle(disallowedUrlPill)).toBe(false);
    expect(await router.handle(disallowedFtpPill)).toBe(false);
    expect(await router.handle(emptyArtifactPill)).toBe(false);
    expect(ports.openWorkspaceTab).toHaveBeenCalledTimes(2);
    expect(ports.sendPrompt).not.toHaveBeenCalled();
  });

  // Story: Clicking a pinned sulla-prompt:// pill sends the decoded prompt directly into the current chat
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A5)
  // Catches: prompt pills opening a browser tab or failing to decode UTF-8/emoji prompt content
  it('sends decoded prompt text into the current chat when a pinned prompt pill is clicked', async() => {
    const promptText = 'Review 🚀 launch checklist & open PRs';
    const [promptPill] = resolver.resolve([
      bookmark({
        id:    'bm-p',
        title: 'Launch Check',
        url:   `sulla-prompt://${ encodeURIComponent(promptText) }`,
      }),
    ]);

    const ports = createActionPorts();
    const router = new StartPagePillActionRouter(ports);

    expect(await router.handle(promptPill)).toBe(true);
    expect(ports.sendPrompt).toHaveBeenCalledWith(promptText);
    expect(ports.openWorkspaceTab).not.toHaveBeenCalled();
  });

  // Story: Malformed URLs, javascript:/data: injection attempts, and folders cannot appear as clickable pills or execute HTML
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (B1)
  // Catches: folders or dangerous URL schemes sneaking onto the start page or raw HTML executing in pill titles
  it('filters out folders, javascript:/data: schemes, and malformed links while escaping HTML in titles', () => {
    const xssTitle = '<img src=x onerror=alert(1)> Safe Link';
    const pills = resolver.resolve([
      bookmark({ id: 'folder-1', kind: 'folder', title: 'Pinned Folder', url: null, pinnedPosition: 0 }),
      bookmark({ id: 'bad-js', title: 'JS', url: 'javascript:alert(1)', pinnedPosition: 1 }),
      bookmark({ id: 'bad-data', title: 'Data', url: 'data:text/html,<script>alert(1)</script>', pinnedPosition: 2 }),
      bookmark({ id: 'bad-prompt', title: 'Malformed Prompt', url: 'sulla-prompt://%E0%A4%A', pinnedPosition: 3 }),
      bookmark({ id: 'bad-file', title: 'Malformed File', url: 'sulla-file://bad.id?path=a.html', pinnedPosition: 4 }),
      bookmark({ id: 'safe', title: xssTitle, url: 'https://example.com', pinnedPosition: 5 }),
    ]);

    expect(pills).toHaveLength(1);
    expect(pills[0].id).toBe('safe');

    const wrapper = mountEmptyState(pills);
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('button').text()).toContain(xssTitle);

    // When ALL pinned rows are invalid/disallowed, resolver falls back to the 4 default prompts
    const allInvalid = resolver.resolve([
      bookmark({ id: 'only-folder', kind: 'folder', url: null }),
      bookmark({ id: 'only-js', url: 'javascript:void(0)' }),
    ]);
    expect(allInvalid).toHaveLength(4);
    expect(allInvalid.every(p => p.isFallback)).toBe(true);
  });

  // Story: Pinned file:// bookmarks are excluded from start-page pills while http(s), sulla-file, sulla-artifact, and sulla-prompt remain valid (MF-4)
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A3, A4, A5, B1; remediation b5f2df88 MF-4)
  // Catches: pinned file:// URLs appearing as start-page pills or passing StartPagePillActionRouter into a browser tab request
  it('excludes pinned file:// bookmarks while preserving http, https, sulla-file, sulla-artifact, and sulla-prompt pills', async() => {
    expect(StartPagePillResolver.isAllowedWebUrl('file:///etc/passwd')).toBe(false);
    expect(StartPagePillResolver.isAllowedWebUrl('http://localhost:30201/')).toBe(true);
    expect(StartPagePillResolver.isAllowedWebUrl('https://example.com')).toBe(true);

    const pills = resolver.resolve([
      bookmark({ id: 'file-etc', title: 'Etc Passwd', url: 'file:///etc/passwd', pinnedPosition: 0 }),
      bookmark({ id: 'file-local', title: 'Local HTML', url: 'file:///Users/jonathon/dashboard.html', pinnedPosition: 1 }),
      bookmark({ id: 'http-ok', title: 'Local HTTP', url: 'http://localhost:30201/', pinnedPosition: 2 }),
      bookmark({ id: 'https-ok', title: 'Docs', url: 'https://sulladesktop.com/docs', pinnedPosition: 3 }),
      bookmark({ id: 'sulla-file-ok', title: 'Dashboard', url: 'sulla-file://file_1?path=Dash%2Findex.html&name=index.html', pinnedPosition: 4 }),
      bookmark({ id: 'artifact-ok', title: 'Report', url: 'sulla-artifact://art_1', pinnedPosition: 5 }),
      bookmark({ id: 'prompt-ok', title: 'Daily', url: 'sulla-prompt://Morning%20brief', pinnedPosition: 6 }),
    ]);

    expect(pills.map(p => ({ id: p.id, kind: p.kind }))).toEqual([
      { id: 'http-ok', kind: 'url' },
      { id: 'https-ok', kind: 'url' },
      { id: 'sulla-file-ok', kind: 'file' },
      { id: 'artifact-ok', kind: 'artifact' },
      { id: 'prompt-ok', kind: 'prompt' },
    ]);

    // When only file:// bookmarks are pinned, resolver falls back to the 4 default prompts.
    const onlyFilePins = resolver.resolve([
      bookmark({ id: 'only-file', title: 'Local', url: 'file:///Users/jonathon/notes.html', pinnedPosition: 0 }),
    ]);
    expect(onlyFilePins).toHaveLength(4);
    expect(onlyFilePins.every(p => p.isFallback)).toBe(true);

    // Direct router invocation with a file:// URL pill is also rejected cleanly.
    const ports = createActionPorts();
    const router = new StartPagePillActionRouter(ports);
    const fileUrlPill: StartPagePill = {
      id:         'direct-file',
      title:      'Local File',
      kind:       'url',
      url:        'file:///etc/passwd',
      tooltip:    'Local File',
      isFallback: false,
    };
    expect(await router.handle(fileUrlPill)).toBe(false);
    expect(ports.openWorkspaceTab).not.toHaveBeenCalled();
    expect(ports.sendPrompt).not.toHaveBeenCalled();
  });

  // Story: 12+ pinned pills with 200+ char titles and emoji/special characters render safely with full tooltips and intact payloads
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (B2)
  // Catches: crashes, dropped pills, or corrupted payloads at scale with long or Unicode/emoji labels
  it('renders 15 pinned pills with 200+ char titles and emoji/special chars without crashing or truncating click payloads', async() => {
    const longTitle = `🔥 ${ 'Quarterly Operations & Telemetry Dashboard '.repeat(6) }`.trim();
    expect(longTitle.length).toBeGreaterThan(200);
    const emojiPrompt = 'Audit café naïve — 100% ✅ metrics & "quotes" <tag>';

    const records: BookmarkRecord[] = [
      bookmark({
        id:             'bm-long',
        title:          longTitle,
        url:            'sulla-file://file_long?path=Dashboards%2Flong.html&name=long.html',
        pinnedPosition: 0,
      }),
      bookmark({
        id:             'bm-emoji-prompt',
        title:          '🚀 Café & "Special" Prompt',
        url:            `sulla-prompt://${ encodeURIComponent(emojiPrompt) }`,
        pinnedPosition: 1,
      }),
      ...Array.from({ length: 13 }, (_, index) => bookmark({
        id:             `bm-extra-${ index + 1 }`,
        title:          `Dashboard #${ index + 1 }`,
        url:            `https://example.com/dash/${ index + 1 }`,
        pinnedPosition: index + 2,
      })),
    ];

    const pills = resolver.resolve(records);
    expect(pills).toHaveLength(15);

    const wrapper = mountEmptyState(pills);
    const buttons = wrapper.findAll('button');
    expect(buttons).toHaveLength(15);
    expect(buttons[0].attributes('title')).toContain(longTitle);
    expect(buttons[0].find('.sug-label').text()).toBe(longTitle);

    await buttons[1].trigger('click');
    const picked = wrapper.emitted('pick')?.[0]?.[0] as StartPagePill;
    expect(picked.id).toBe('bm-emoji-prompt');
    expect(picked.prompt).toBe(emojiPrompt);
  });
});
