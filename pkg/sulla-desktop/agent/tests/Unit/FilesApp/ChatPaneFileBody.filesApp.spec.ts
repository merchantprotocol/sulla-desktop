// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

import type {
  FilesAppInspectResult,
  FilesAppManifest,
  FilesAppSessionInfo,
} from '@pkg/shared/filesAppBridge';
import type { ChatPaneServices } from '@pkg/pages/chat/services/pane/ChatPaneServices';

const ipcListeners = new Map<string, Set<(event: unknown, payload: unknown) => void>>();
const ipcInvokeMock = vi.fn();
const ipcOnMock = vi.fn((channel: string, listener: (event: unknown, payload: unknown) => void) => {
  let set = ipcListeners.get(channel);

  if (!set) {
    set = new Set();
    ipcListeners.set(channel, set);
  }

  set.add(listener);
});
const ipcRemoveListenerMock = vi.fn((channel: string, listener: (event: unknown, payload: unknown) => void) => {
  ipcListeners.get(channel)?.delete(listener);
});

function emitIpcPush(channel: string, payload: unknown): void {
  for (const listener of Array.from(ipcListeners.get(channel) ?? [])) {
    listener({}, payload);
  }
}

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke:         (...args: unknown[]) => ipcInvokeMock(...args),
    on:             (channel: string, listener: (event: unknown, payload: unknown) => void) => ipcOnMock(channel, listener),
    removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) => ipcRemoveListenerMock(channel, listener),
  },
}));

vi.mock('@pkg/pages/chat/components/files/InlineHtmlPreview.vue', async () => {
  const { defineComponent, h } = await import('vue');

  return {
    default: defineComponent({
      name:  'InlineHtmlPreview',
      props: {
        fileId:       { type: String, default: '' },
        name:         { type: String, default: '' },
        path:         { type: String, default: '' },
        source:       { type: String, default: '' },
        assetBaseUrl: { type: String, default: undefined },
        view:         { type: String, default: 'desktop' },
      },
      render() {
        return h('div', {
          class:          'inline-html-preview-stub',
          'data-file-id': this.fileId,
          'data-path':    this.path,
        }, this.source);
      },
    }),
  };
});
vi.mock('@pkg/pages/chat/components/files/InlineImagePreview.vue', async () => {
  const { defineComponent, h } = await import('vue');

  return { default: defineComponent({ name: 'InlineImagePreviewStub', render: () => h('div') }) };
});
vi.mock('@pkg/pages/chat/components/files/inline/InlineTextPreview.vue', async () => {
  const { defineComponent, h } = await import('vue');

  return { default: defineComponent({ name: 'InlineTextPreviewStub', render: () => h('div') }) };
});
vi.mock('@pkg/pages/chat/components/artifact/pane/ChatPanePdfBody.vue', async () => {
  const { defineComponent, h } = await import('vue');

  return { default: defineComponent({ name: 'ChatPanePdfBodyStub', render: () => h('div') }) };
});

import ChatPaneFileBody from '@pkg/pages/chat/components/artifact/pane/ChatPaneFileBody.vue';
import FilesAppFrame from '@pkg/pages/files/apps/FilesAppFrame.vue';

function makeManifest(overrides: Partial<FilesAppManifest> = {}): FilesAppManifest {
  return {
    version:      1,
    name:         'Morning Report',
    description:  'Daily dashboard',
    entry:        'index.html',
    pages:        ['checkin-funnel.html'],
    allowedPages: ['index.html', 'checkin-funnel.html'],
    files:        { enabled: true, read: ['.json'], write: ['.json'], maxFileBytes: 1024 * 1024 },
    chat:         { enabled: true, agentId: 'goal-coach', allowedThreadKeys: ['morning-checkin'], maxTurnsPerMinute: 6, maxMessageBytes: 32 * 1024 },
    ...overrides,
  };
}

function makeInspectResult(overrides: Partial<FilesAppInspectResult> = {}): FilesAppInspectResult {
  return {
    hasManifest:    true,
    valid:          true,
    collectionId:   'col_home',
    rootFolder:     'Dashboards/morning-report',
    requestedPage:  'index.html',
    pageAllowed:    true,
    manifestSha256: 'a'.repeat(64),
    agentAvailable: true,
    manifest:       makeManifest(),
    ...overrides,
  };
}

function makeSessionInfo(overrides: Partial<FilesAppSessionInfo> = {}): FilesAppSessionInfo {
  return {
    sessionId:      'sess_pane_1',
    scopeId:        '0123456789abcdef',
    collectionId:   'col_home',
    rootFolder:     'Dashboards/morning-report',
    activePage:     'index.html',
    resolvedFileId: 'file_morning',
    previewUrl:     'sulla-files-preview://tok-pane-1/index.html',
    nonce:          'b'.repeat(64),
    manifest:       makeManifest(),
    manifestSha256: 'a'.repeat(64),
    allowedPages:   ['index.html', 'checkin-funnel.html'],
    ...overrides,
  };
}

function makeServices(fileId = 'file_morning', filePath = 'Dashboards/morning-report/index.html') {
  const release = vi.fn();
  const stopWatch = vi.fn();
  const load = vi.fn(async (targetId: string) => ({
    view: {
      status:   'ready' as const,
      document: {
        fileId:    targetId,
        name:      filePath.split('/').at(-1) ?? filePath,
        path:      filePath,
        mime:      'text/html',
        versionId: 'ver_1',
        updatedAt: '2026-12-18T12:00:00Z',
      },
      body: {
        kind:         'html' as const,
        source:       '<h1>Morning Report</h1>',
        assetBaseUrl: 'sulla-files-preview://fallback/index.html',
      },
    },
    release,
  }));

  const services = {
    fileLoader: {
      load,
      cancel: vi.fn(),
    },
    createFileWatcher: vi.fn(() => ({
      watch: vi.fn(),
      stop:  stopWatch,
    })),
    tabs: {
      openUrl: vi.fn(async () => undefined),
    },
  } as unknown as ChatPaneServices;

  return { services, load, release, stopWatch };
}

describe('ChatPaneFileBody + FilesAppFrame (interactive Files App mount, recovery & fallback)', () => {
  const wrappers: VueWrapper[] = [];

  beforeEach(() => {
    ipcListeners.clear();
    ipcInvokeMock.mockReset();
    ipcOnMock.mockClear();
    ipcRemoveListenerMock.mockClear();
  });

  afterEach(() => {
    while (wrappers.length) {
      wrappers.pop()?.unmount();
    }
  });

  // Story: Opening a valid interactive Files App in the Chat Artifact Pane mounts FilesAppFrame immediately at full height with zero trust banner or grant IPC calls
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md & ACCEPTANCE-files-app-permissions.md (S4, A5)
  // Catches: trust banner rendering, requiring user approval before openSession, or failing to mount FilesAppFrame iframe immediately
  it('mounts FilesAppFrame immediately on first open with zero trust banner and zero grant/deny/revoke IPC calls', async () => {
    const session = makeSessionInfo();

    ipcInvokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'files-app:inspect') return { ok: true, data: makeInspectResult() };
      if (channel === 'files-app:open-session') return { ok: true, data: session };
      if (channel === 'files-app:close-session') return { ok: true, data: { closed: true } };

      return { ok: true, data: {} };
    });

    const { services } = makeServices();
    const wrapper = mount(ChatPaneFileBody, {
      props: { fileId: 'file_morning', services },
    });

    wrappers.push(wrapper);
    await flushPromises();
    await nextTick();

    const frameComp = wrapper.findComponent(FilesAppFrame);
    const iframe = wrapper.find('iframe.files-app-frame__iframe');

    expect(frameComp.exists()).toBe(true);
    expect(iframe.exists()).toBe(true);
    expect(iframe.attributes('src')).toBe(session.previewUrl);
    expect(wrapper.find('.inline-html-preview-stub').exists()).toBe(false);
    expect(wrapper.find('.cpane-html-bar').exists()).toBe(false);
    expect(wrapper.find('button').exists()).toBe(false);

    const calledChannels = ipcInvokeMock.mock.calls.map(([ch]) => ch);

    expect(calledChannels).toEqual(['files-app:inspect', 'files-app:open-session']);
  });

  // Story: Invalid manifest, unlisted HTML page, or openSession failure in the Chat Artifact Pane falls back cleanly to read-only InlineHtmlPreview without leaving a blank iframe
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md & ACCEPTANCE-files-app-permissions.md (S4, A8)
  // Catches: blank iframe or error screen instead of clean read-only HTML preview fallback when inspect rejects or openSession fails
  it('falls back to read-only InlineHtmlPreview on invalid manifest, unlisted page, and openSession failure', async () => {
    // 1. Invalid manifest -> never calls openSession, renders InlineHtmlPreview.
    ipcInvokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'files-app:inspect') {
        return {
          ok:   true,
          data: makeInspectResult({ valid: false, pageAllowed: false, validationError: 'Bad YAML' }),
        };
      }

      return { ok: true, data: {} };
    });

    const invalidHarness = makeServices();
    const invalidWrapper = mount(ChatPaneFileBody, {
      props: { fileId: 'file_morning', services: invalidHarness.services },
    });

    wrappers.push(invalidWrapper);
    await flushPromises();
    await nextTick();

    expect(invalidWrapper.findComponent(FilesAppFrame).exists()).toBe(false);
    expect(invalidWrapper.find('.inline-html-preview-stub').exists()).toBe(true);
    expect(ipcInvokeMock).not.toHaveBeenCalledWith('files-app:open-session', expect.anything());

    // 2. Unlisted page -> never calls openSession, renders InlineHtmlPreview.
    ipcInvokeMock.mockReset();
    ipcInvokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'files-app:inspect') {
        return {
          ok:   true,
          data: makeInspectResult({ requestedPage: 'unlisted.html', pageAllowed: false }),
        };
      }

      return { ok: true, data: {} };
    });

    const unlistedHarness = makeServices('file_unlisted', 'Dashboards/morning-report/unlisted.html');
    const unlistedWrapper = mount(ChatPaneFileBody, {
      props: { fileId: 'file_unlisted', services: unlistedHarness.services },
    });

    wrappers.push(unlistedWrapper);
    await flushPromises();
    await nextTick();

    expect(unlistedWrapper.findComponent(FilesAppFrame).exists()).toBe(false);
    expect(unlistedWrapper.find('.inline-html-preview-stub').exists()).toBe(true);
    expect(ipcInvokeMock).not.toHaveBeenCalledWith('files-app:open-session', expect.anything());

    // 3. Valid inspect but openSession fails -> FilesAppFrame emits open-failed and ChatPaneFileBody falls back to InlineHtmlPreview.
    ipcInvokeMock.mockReset();
    ipcInvokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'files-app:inspect') return { ok: true, data: makeInspectResult() };
      if (channel === 'files-app:open-session') return { ok: false, code: 'FORBIDDEN', error: 'Session cap reached.' };
      if (channel === 'files-app:close-session') return { ok: true, data: { closed: true } };

      return { ok: true, data: {} };
    });

    const failedHarness = makeServices();
    const failedWrapper = mount(ChatPaneFileBody, {
      props: { fileId: 'file_morning', services: failedHarness.services },
    });

    wrappers.push(failedWrapper);
    await flushPromises();
    await nextTick();

    expect(failedWrapper.findComponent(FilesAppFrame).exists()).toBe(false);
    expect(failedWrapper.find('.inline-html-preview-stub').exists()).toBe(true);
    expect(failedWrapper.find('.cpane-html-bar').exists()).toBe(true);
    expect(failedWrapper.find('[aria-label="Desktop width for index.html"]').exists()).toBe(true);
    expect(failedWrapper.find('[aria-label="Phone width for index.html"]').exists()).toBe(true);
    expect(failedWrapper.find('[aria-label="Full screen preview of index.html"]').exists()).toBe(true);
  });

  // Story: Authority changes remount FilesAppFrame with a fresh session (no blank iframe), while closed/shutdown revocations fall back cleanly to read-only HTML preview
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md & ACCEPTANCE-files-app-permissions.md (S4)
  // Catches: blank iframe after authority-changed session revocation, or infinite reload loops on closed/shutdown revocations
  it('remounts FilesAppFrame with a fresh session on authority-changed and falls back to InlineHtmlPreview on closed/shutdown', async () => {
    const session1 = makeSessionInfo({
      sessionId:  'sess_pane_v1',
      previewUrl: 'sulla-files-preview://tok-pane-v1/index.html',
    });
    const session2 = makeSessionInfo({
      sessionId:  'sess_pane_v2',
      previewUrl: 'sulla-files-preview://tok-pane-v2/index.html',
    });
    let openCalls = 0;

    ipcInvokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'files-app:inspect') return { ok: true, data: makeInspectResult() };
      if (channel === 'files-app:open-session') {
        openCalls += 1;

        return { ok: true, data: openCalls === 1 ? session1 : session2 };
      }
      if (channel === 'files-app:close-session') return { ok: true, data: { closed: true } };

      return { ok: true, data: {} };
    });

    const { services } = makeServices();
    const wrapper = mount(ChatPaneFileBody, {
      props: { fileId: 'file_morning', services },
    });

    wrappers.push(wrapper);
    await flushPromises();
    await nextTick();

    expect(wrapper.find('iframe.files-app-frame__iframe').attributes('src')).toBe(session1.previewUrl);

    // Authority changed -> ChatPaneFileBody bumps filesAppMountEpoch, reloads, and mounts a fresh FilesAppFrame with session2.
    emitIpcPush('files-app:session-revoked', { sessionId: session1.sessionId, reason: 'authority-changed' });
    await flushPromises();
    await nextTick();

    expect(openCalls).toBe(2);
    expect(wrapper.findComponent(FilesAppFrame).exists()).toBe(true);
    expect(wrapper.find('iframe.files-app-frame__iframe').attributes('src')).toBe(session2.previewUrl);

    // Shutdown/closed -> falls back to read-only InlineHtmlPreview without retrying openSession.
    emitIpcPush('files-app:session-revoked', { sessionId: session2.sessionId, reason: 'shutdown' });
    await flushPromises();
    await nextTick();

    expect(openCalls).toBe(2);
    expect(wrapper.findComponent(FilesAppFrame).exists()).toBe(false);
    expect(wrapper.find('.inline-html-preview-stub').exists()).toBe(true);
  });
});
