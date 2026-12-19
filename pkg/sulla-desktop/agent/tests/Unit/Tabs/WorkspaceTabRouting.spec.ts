// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  WorkspaceTabLauncher,
  type WorkspaceTabArtifactLookupResult,
  type WorkspaceTabCreateOptions,
  type WorkspaceTabLauncherPorts,
} from '@pkg/composables/WorkspaceTabLauncher';
import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import { WorkspaceTabRequestValidator } from '@pkg/shared/workspaceTabRequest';

function makeChatTab(id = 'tab-chat-1'): BrowserTab {
  return {
    id,
    url:            'about:blank',
    title:          'Chat',
    favicon:        '',
    loading:        false,
    mode:           'chat',
    lastAccessedAt: 100,
  };
}

function createHarness(options: {
  initialTabs?: BrowserTab[];
  now?: () => number;
  getArtifactById?: (artifactId: string) => Promise<WorkspaceTabArtifactLookupResult | null>;
  supportsDocumentEditor?: (path: string) => boolean;
} = {}) {
  const tabs: BrowserTab[] = [...(options.initialTabs ?? [makeChatTab()])];
  let seq = 1;
  const focused: string[] = [];
  const openedDocs: Array<{ documentFile: { fileId: string; path: string; collectionId?: string; reloadNonce?: number }; focus?: boolean }> = [];

  const ports: WorkspaceTabLauncherPorts = {
    getTabs: () => tabs,
    createTab: vi.fn((url: string, opts?: WorkspaceTabCreateOptions) => {
      const tab: BrowserTab = {
        id:             `tab-${ seq++ }`,
        url,
        title:          opts?.title ?? 'New Tab',
        favicon:        '',
        loading:        false,
        mode:           opts?.mode ?? 'browser',
        lastAccessedAt: 200,
        ...(opts?.initialAgentId ? { initialAgentId: opts.initialAgentId } : {}),
        ...(opts?.initialPrompt ? { initialPrompt: opts.initialPrompt } : {}),
        ...(opts?.initialPromptMode ? { initialPromptMode: opts.initialPromptMode } : {}),
        ...(opts?.filesNavigation ? { filesNavigation: opts.filesNavigation } : {}),
        ...(opts?.documentFile ? { documentFile: opts.documentFile } : {}),
      };
      tabs.push(tab);

      return tab;
    }),
    updateTab: vi.fn((id: string, updates: Partial<Omit<BrowserTab, 'id'>>) => {
      const target = tabs.find(tab => tab.id === id);
      if (target) Object.assign(target, updates);
    }),
    openDocumentTab: vi.fn((documentFile, focus) => {
      openedDocs.push({ documentFile, focus });
      const existing = tabs.find(tab => tab.mode === 'paper' && tab.documentFile?.fileId === documentFile.fileId);
      if (existing) {
        existing.documentFile = { ...existing.documentFile, ...documentFile };
        if (focus) focused.push(existing.id);

        return existing;
      }
      const tab: BrowserTab = {
        id:             `paper-${ seq++ }`,
        url:            'about:blank',
        title:          documentFile.path.split('/').at(-1) || 'Paper',
        favicon:        '',
        loading:        false,
        mode:           'paper',
        documentFile,
        lastAccessedAt: 200,
      };
      tabs.push(tab);
      if (focus) focused.push(tab.id);

      return tab;
    }),
    focusTab: vi.fn((tabId: string) => { focused.push(tabId); }),
    getArtifactById: vi.fn(options.getArtifactById ?? (async() => null)),
    supportsDocumentEditor: options.supportsDocumentEditor ?? ((filePath: string) => /\.(html?|md)$/i.test(filePath)),
    now: options.now,
  };

  return {
    tabs,
    focused,
    openedDocs,
    ports,
    launcher: new WorkspaceTabLauncher(ports),
  };
}

afterEach(() => {
  WorkspaceTabLauncher.resetShared();
  vi.restoreAllMocks();
});

describe('WorkspaceTabRequestValidator', () => {
  // Story: Cross-process workspace tab requests validate schemes, reloadNonce, artifact ids, and chat prompt payloads before opening tabs
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A3, A4, A9, B1, B3, B4; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: unsafe browser schemes, malformed reloadNonce, oversized initialPrompt, or invalid prompt modes crossing the IPC boundary
  it('validates paper, browser, artifact, and chat requests and rejects unsafe or malformed payloads', () => {
    expect(WorkspaceTabRequestValidator.validate({
      mode: 'paper',
      documentFile: { fileId: 'file_1', path: 'Dashboards/kpi.html', collectionId: 'col_1', reloadNonce: 42 },
    })).toEqual({
      mode: 'paper',
      documentFile: { fileId: 'file_1', path: 'Dashboards/kpi.html', collectionId: 'col_1', reloadNonce: 42 },
    });

    expect(WorkspaceTabRequestValidator.validate({
      mode: 'browser',
      url: '  https://example.com/app  ',
      title: 'App',
      reuseExisting: true,
    })).toEqual({
      mode: 'browser',
      url: 'https://example.com/app',
      title: 'App',
      reuseExisting: true,
    });

    expect(WorkspaceTabRequestValidator.validate({
      mode: 'browser',
      url: 'http://localhost:30201/',
      title: 'Local Service',
    })).toEqual({
      mode: 'browser',
      url: 'http://localhost:30201/',
      title: 'Local Service',
    });

    expect(WorkspaceTabRequestValidator.validate({
      mode: 'artifact',
      artifactId: '  art_123  ',
      title: 'Q4 Report',
    })).toEqual({
      mode: 'artifact',
      artifactId: 'art_123',
      title: 'Q4 Report',
    });

    expect(WorkspaceTabRequestValidator.validate({
      mode: 'chat',
      initialPrompt: 'Summarize metrics',
      initialPromptMode: 'prefill',
    })).toEqual({
      mode: 'chat',
      initialPrompt: 'Summarize metrics',
      initialPromptMode: 'prefill',
    });

    const invalidRequests: unknown[] = [
      null,
      { mode: 'unknown' },
      { mode: 'browser', url: 'javascript:alert(1)' },
      { mode: 'browser', url: 'data:text/html,hi' },
      { mode: 'browser', url: 'file:///etc/passwd' },
      { mode: 'browser', url: 'file:///Users/jonathon/dashboard.html' },
      { mode: 'browser', url: 'ftp://example.com/archive.zip' },
      { mode: 'browser', url: 'sulla-file://file_1?path=index.html' },
      { mode: 'browser', url: 'app://./index.html' },
      { mode: 'browser', url: 'https://example.com', reuseExisting: 'yes' },
      { mode: 'paper', documentFile: { fileId: 'file_1', path: 'a.html', reloadNonce: Number.POSITIVE_INFINITY } },
      { mode: 'artifact', artifactId: '   ' },
      { mode: 'artifact', artifactId: 'a'.repeat(257) },
      { mode: 'chat', initialPrompt: '   ' },
      { mode: 'chat', initialPrompt: 'x'.repeat(4001) },
      { mode: 'chat', initialPrompt: 'Hi', initialPromptMode: 'auto-send' },
    ];

    for (const bad of invalidRequests) {
      expect(() => WorkspaceTabRequestValidator.validate(bad), JSON.stringify(bad)).toThrow();
    }
  });

  // Story: Back to Files navigation from a Paper tab validates clean folder paths (including root) while rejecting traversal, control chars, and invalid file references without weakening detail/versions/share-review checks
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N8)
  // Catches: valid folder navigation (root '' or nested relative path) being blocked across IPC, path traversal or backslashes slipping past validation, or detail/versions/share-review losing strict fileId/path checks
  it('validates section: files folder navigation and keeps detail, versions, and share-review strict', () => {
    // Valid folder navigation: root '', nested relative path, optional collectionId, optional valid fileId.
    expect(WorkspaceTabRequestValidator.validate({
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: '', section: 'files' },
    })).toEqual({
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: '', section: 'files' },
    });

    expect(WorkspaceTabRequestValidator.validate({
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: 'Reports/Frontend/2026', section: 'files', collectionId: 'col_home', fileId: 'file_abc-1' },
    })).toEqual({
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: 'Reports/Frontend/2026', section: 'files', collectionId: 'col_home', fileId: 'file_abc-1' },
    });

    // Valid file-reference sections still work as before.
    for (const section of ['detail', 'versions', 'share-review'] as const) {
      expect(WorkspaceTabRequestValidator.validate({
        mode:            'files',
        title:           'Files',
        filesNavigation: { fileId: 'file_123', path: 'Reports/a.md', section, collectionId: 'col_1', versionId: 'ver_1' },
      })).toEqual({
        mode:            'files',
        title:           'Files',
        filesNavigation: { fileId: 'file_123', path: 'Reports/a.md', section, collectionId: 'col_1', versionId: 'ver_1' },
      });
    }

    const invalidFilesRequests: unknown[] = [
      // Traversal / dot segments
      { mode: 'files', title: 'Files', filesNavigation: { path: '..', section: 'files' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: '.', section: 'files' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports/../Secrets', section: 'files' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports/./Sub', section: 'files' } },
      // Backslashes and leading/trailing/empty slashes
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports\\Sub', section: 'files' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: '/Reports', section: 'files' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports/', section: 'files' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports//Sub', section: 'files' } },
      // Control characters
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports\u0000Sub', section: 'files' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports\nSub', section: 'files' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports\u007fSub', section: 'files' } },
      // Disallowed versionId or invalid fileId / collectionId / path type on folder navigation
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports', section: 'files', versionId: 'ver_1' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports', section: 'files', fileId: '../bad' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports', section: 'files', fileId: '' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports', section: 'files', collectionId: 123 } },
      { mode: 'files', title: 'Files', filesNavigation: { path: null, section: 'files' } },
      // Strict checks preserved for detail, versions, share-review
      { mode: 'files', title: 'Files', filesNavigation: { path: '', section: 'detail', fileId: 'file_1' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports/a.md', section: 'detail' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports/a.md', section: 'versions', fileId: '../escape' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports/a.md', section: 'share-review', fileId: 'file_1', versionId: '../escape' } },
      { mode: 'files', title: 'Files', filesNavigation: { path: 'Reports/a.md', section: 'publish', fileId: 'file_1' } },
    ];

    for (const bad of invalidFilesRequests) {
      expect(() => WorkspaceTabRequestValidator.validate(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

describe('WorkspaceTabLauncher · Full-width tab routing, rapid-click dedupe & B4 fresh reload', () => {
  // Story: Clicking a pinned sulla-file:// dashboard pill opens it in a full-width Paper tab with fresh reloadNonce while leaving the chat tab untouched
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A3, B4; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: paper opens mutating the existing chat tab or dropping reloadNonce on subsequent clicks
  it('routes paper requests with reloadNonce to full-width document tabs and leaves the chat tab untouched', async() => {
    const chat = makeChatTab('chat-origin');
    const { tabs, openedDocs, launcher } = createHarness({ initialTabs: [chat] });

    const first = await launcher.open({
      mode: 'paper',
      documentFile: { fileId: 'file_kpi', path: 'Dashboards/kpi.html', reloadNonce: 1 },
    });
    const second = await launcher.open({
      mode: 'paper',
      documentFile: { fileId: 'file_kpi', path: 'Dashboards/kpi.html', reloadNonce: 2 },
    });

    expect(first?.mode).toBe('paper');
    expect(second?.id).toBe(first?.id);
    expect(second?.documentFile?.reloadNonce).toBe(2);
    expect(openedDocs.map(d => d.documentFile.reloadNonce)).toEqual([1, 2]);
    // Original chat tab remains intact and untouched.
    expect(tabs[0]).toEqual(chat);
  });

  // Story: Clicking a pinned http(s):// pill opens a full-width browser tab without mutating chat and deduplicates rapid double-clicks
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A4; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: double-clicking a web pill opening duplicate browser tabs or breaking reuseExisting focus behavior
  it('opens http(s) pills in a full-width browser tab, deduplicates rapid clicks within 1500ms, and leaves chat untouched', async() => {
    let now = 5_000;
    const chat = makeChatTab('chat-origin');
    const { tabs, focused, ports, launcher } = createHarness({ initialTabs: [chat], now: () => now });

    const tab1 = await launcher.open({ mode: 'browser', url: 'https://grafana.example/overview/', title: 'Grafana' });
    // Rapid second click with equivalent URL (no trailing slash + #section) within 1500ms refocuses instead of duplicating.
    now += 400;
    const tab2 = await launcher.open({ mode: 'browser', url: 'https://grafana.example/overview#top', title: 'Grafana' });

    expect(tab1?.mode).toBe('browser');
    expect(tab2?.id).toBe(tab1?.id);
    expect(ports.createTab).toHaveBeenCalledTimes(1);
    expect(focused).toEqual([tab1!.id, tab1!.id]);

    // After the dedupe window expires, reuseExisting: true still reuses the existing tab.
    now += WorkspaceTabLauncher.BROWSER_DEDUPE_WINDOW_MS + 100;
    const reused = await launcher.open({ mode: 'browser', url: 'https://grafana.example/overview', reuseExisting: true });
    expect(reused?.id).toBe(tab1?.id);
    expect(ports.createTab).toHaveBeenCalledTimes(1);

    // Without reuseExisting after the dedupe window, a deliberate new click opens a fresh browser tab.
    const tab3 = await launcher.open({ mode: 'browser', url: 'https://grafana.example/overview' });
    expect(tab3?.id).not.toBe(tab1?.id);
    expect(ports.createTab).toHaveBeenCalledTimes(2);
    expect(tabs[0]).toEqual(chat);
  });

  // Story: Clicking a pinned sulla-artifact:// pill opens it in a full-width tab (Files Paper or fallback document) and prevents duplicate tabs on concurrent clicks
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A4; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: rapid double-clicks creating duplicate artifact tabs, synced Files artifacts bypassing Paper, or unsanitized fallback content
  it('routes synced artifacts to Paper, guards in-flight duplicate clicks, and renders escaped fallback document tabs without touching chat', async() => {
    let resolveLookup!: (value: WorkspaceTabArtifactLookupResult | null) => void;
    const pendingLookup = new Promise<WorkspaceTabArtifactLookupResult | null>(resolve => { resolveLookup = resolve; });
    const chat = makeChatTab('chat-origin');
    const { tabs, ports, launcher } = createHarness({
      initialTabs: [chat],
      getArtifactById: async(artifactId) => {
        if (artifactId === 'art_synced') {
          return {
            threadId: 'thread-1',
            history: null,
            artifact: {
              id: 'art_synced',
              name: 'Metrics.html',
              kind: 'html',
              content: '<h1>Metrics</h1>',
              filesRegistrationStatus: 'synced',
              filesFileId: 'file_metrics',
              filesPath: 'Reports/Metrics.html',
              filesCollectionId: 'col_main',
            } as any,
          };
        }

        return pendingLookup;
      },
    });

    // Synced Files artifact routes to full-width Paper tab.
    const syncedTab = await launcher.open({ mode: 'artifact', artifactId: 'art_synced' });
    expect(syncedTab?.mode).toBe('paper');
    expect(syncedTab?.documentFile).toEqual({
      fileId: 'file_metrics',
      path: 'Reports/Metrics.html',
      collectionId: 'col_main',
    });

    // Concurrent rapid double-clicks on an async fallback artifact resolve to a single document tab.
    const firstClick = launcher.open({ mode: 'artifact', artifactId: 'art_code', title: 'Audit' });
    const secondClick = launcher.open({ mode: 'artifact', artifactId: 'art_code', title: 'Audit' });

    resolveLookup({
      threadId: 'thread-2',
      history: null,
      artifact: {
        id: 'art_code',
        name: 'Audit <script>',
        kind: 'code',
        language: 'ts',
        content: 'const x = "<img onerror=alert(1)>";',
      } as any,
    });

    const [doc1, doc2] = await Promise.all([firstClick, secondClick]);
    expect(doc1?.mode).toBe('document');
    expect(doc2).toBeNull();
    expect(doc1?.content).toContain('&lt;img onerror=alert(1)&gt;');
    expect(doc1?.content).not.toContain('<script>');

    // Clicking the already-open artifact focuses it without fetching again.
    const refocused = await launcher.open({ mode: 'artifact', artifactId: 'art_code' });
    expect(refocused?.id).toBe(doc1?.id);
    expect(ports.getArtifactById).toHaveBeenCalledTimes(2);
    expect(tabs[0]).toEqual(chat);
  });
});
