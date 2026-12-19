// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';

import type {
  FilesAppInspectResult,
  FilesAppManifest,
  FilesAppPortResponse,
  FilesAppSessionInfo,
} from '@pkg/shared/filesAppBridge';
import type { FilesDataSource, FilesItem } from '@pkg/pages/files/types';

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

vi.mock('@pkg/composables/useBookmarks', () => ({
  useBookmarks: () => ({
    addBookmark: vi.fn(async () => undefined),
    records:     ref([]),
  }),
}));

vi.mock('@pkg/pages/files/ShareSheet.vue', () => ({
  default: defineComponent({ name: 'ShareSheetStub', render: () => h('div') }),
}));

let capturedEditorProps: {
  previewUrl?:    string;
  sandboxFlags?:  string;
  onNavigate?:    (href: string) => void;
  onFrameRender?: (state: { frame: HTMLIFrameElement; useSavedUrl: boolean; previewUrl: string }) => void;
} = {};

const StubHtmlEditor = defineComponent({
  name:  'StubHtmlEditor',
  props: {
    modelValue:    { type: String, default: '' },
    previewUrl:    { type: String, default: undefined },
    sandboxFlags:  { type: String, default: undefined },
    onNavigate:    { type: Function, default: undefined },
    onFrameRender: { type: Function, default: undefined },
  },
  setup(props) {
    return () => {
      capturedEditorProps = {
        previewUrl:    props.previewUrl,
        sandboxFlags:  props.sandboxFlags,
        onNavigate:    props.onNavigate as ((href: string) => void) | undefined,
        onFrameRender: props.onFrameRender as ((state: { frame: HTMLIFrameElement; useSavedUrl: boolean; previewUrl: string }) => void) | undefined,
      };

      return h('div', { class: 'stub-html-editor', 'data-preview-url': props.previewUrl ?? '' });
    };
  },
});

vi.mock('@pkg/pages/files/editor/registry', () => ({
  editorTypeForPath: () => ({
    id:        'html',
    label:     'HTML',
    component: StubHtmlEditor,
    parse:     (value: string) => ({ content: value, properties: {} }),
    serialize: ({ content }: { content: string }) => content,
  }),
}));

import DocumentEditorShell from '@pkg/pages/files/editor/DocumentEditorShell.vue';

function makeHtmlItem(id = 'file_morning', filePath = 'Projects/goal-journal/morning-report.html'): FilesItem {
  return {
    id,
    name:             filePath.split('/').at(-1) ?? filePath,
    path:             filePath,
    folder:           false,
    size:             128,
    currentVersionId: 'ver_1',
    updatedAt:        '2026-12-17T10:00:00Z',
    capabilities:     { canEdit: true },
  } as unknown as FilesItem;
}

function makeDataSource(): FilesDataSource {
  return {
    load:            vi.fn(async () => ({ collection: { id: 'col_home', orgId: 'org_1', ownerUserId: 'user_1' }, items: [] })),
    detail:          vi.fn(async (fileId: string) => ({ id: fileId, version: { id: 'ver_1' }, links: [], capabilities: { canEdit: true } })),
    preview:         vi.fn(async () => ({ data: new TextEncoder().encode('<!doctype html><html><body>Hi</body></html>') })),
    saveContent:     vi.fn(async () => ({ status: 'saved', versionId: 'ver_2' })),
    history:         vi.fn(async () => []),
    operate:         vi.fn(async () => undefined),
    downloadFile:    vi.fn(async () => undefined),
    openHtmlPreview: vi.fn(async () => ({ token: 'plain_tok', url: 'sulla-files-preview://plain_tok/morning-report.html' })),
    revokeHtmlPreview: vi.fn(async () => undefined),
  } as unknown as FilesDataSource;
}

function makeManifest(overrides: Partial<FilesAppManifest> = {}): FilesAppManifest {
  return {
    version:      1,
    name:         'Goal Journal',
    description:  'Morning report and check-in funnel',
    entry:        'morning-report.html',
    pages:        ['checkin.html'],
    allowedPages: ['morning-report.html', 'checkin.html'],
    files:        { enabled: true, read: ['.json'], write: ['.json'], maxFileBytes: 1024 * 1024 },
    chat:         { enabled: true, agentId: 'goal-coach', allowedThreadKeys: ['checkin'], maxTurnsPerMinute: 6, maxMessageBytes: 32 * 1024 },
    ...overrides,
  };
}

function makeInspectResult(overrides: Partial<FilesAppInspectResult> = {}): FilesAppInspectResult {
  return {
    hasManifest:    true,
    valid:          true,
    collectionId:   'col_home',
    rootFolder:     'Projects/goal-journal',
    requestedPage:  'morning-report.html',
    pageAllowed:    true,
    manifestSha256: 'a'.repeat(64),
    agentAvailable: true,
    manifest:       makeManifest(),
    ...overrides,
  };
}

function makeSessionInfo(overrides: Partial<FilesAppSessionInfo> = {}): FilesAppSessionInfo {
  return {
    sessionId:      'sess_doc_1',
    scopeId:        'scope_goal_journal',
    collectionId:   'col_home',
    rootFolder:     'Projects/goal-journal',
    activePage:     'morning-report.html',
    resolvedFileId: 'file_morning',
    previewUrl:     'sulla-files-preview://550e8400-e29b-41d4-a716-446655440000/morning-report.html',
    nonce:          'b'.repeat(64),
    manifest:       makeManifest(),
    manifestSha256: 'a'.repeat(64),
    allowedPages:   ['morning-report.html', 'checkin.html'],
    ...overrides,
  };
}

async function sendPortRpc(port: MessagePort, id: string, method: string, params?: Record<string, unknown>): Promise<FilesAppPortResponse> {
  return new Promise<FilesAppPortResponse>((resolve) => {
    port.onmessage = (ev: MessageEvent) => {
      const data = ev.data as FilesAppPortResponse;

      if (data && data.id === id) {
        resolve(data);
      }
    };
    port.postMessage({ id, method, ...(params !== undefined ? { params } : {}) });
  });
}

describe('DocumentEditorShell (Files App navigation confinement)', () => {
  const openPorts: MessagePort[] = [];

  beforeEach(() => {
    capturedEditorProps = {};
    ipcListeners.clear();
    ipcInvokeMock.mockReset();
    ipcOnMock.mockClear();
    ipcRemoveListenerMock.mockClear();
  });

  afterEach(() => {
    while (openPorts.length) {
      try {
        openPorts.pop()?.close();
      } catch {
        // Ignore already-closed ports.
      }
    }
  });

  // Story: Multi-page navigation in Document Tab (both bridge app.navigate RPC and HTML anchor clicks) routes through filesAppIpc.openSession so manifest allowlist and rootFolder confinement are enforced with PATH_DENIED
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 Document Tab navigation confinement, MUST-2)
  // Catches: DocumentEditorShell bypassing openSession on HTML link clicks or app.navigate, collapsing traversal paths before policy check, or dropping PATH_DENIED error codes
  it('routes both requestFileNavigation and filesAppBridge.onNavigate through filesAppIpc.openSession and enforces PATH_DENIED', async () => {
    const initialSession = makeSessionInfo();
    const checkinSession = makeSessionInfo({
      sessionId:      'sess_doc_2',
      nonce:          'c'.repeat(64),
      previewUrl:     'sulla-files-preview://660e8400-e29b-41d4-a716-446655440000/checkin.html',
      activePage:     'checkin.html',
      resolvedFileId: 'file_checkin',
      query:          '?day=2',
      hash:           '#top',
    });

    ipcInvokeMock.mockImplementation(async (channel: string, payload: Record<string, unknown>) => {
      if (channel === 'files-app:inspect') {
        return { ok: true, data: makeInspectResult() };
      }

      if (channel === 'files-app:open-session') {
        if (payload.fileId === 'file_morning') {
          return { ok: true, data: initialSession };
        }

        if (payload.page === '../outside.html' || payload.page === 'unlisted.html') {
          return { ok: false, code: 'PATH_DENIED', error: 'Target page is outside manifest allowlist.' };
        }

        if (payload.page === 'checkin.html?day=2#top') {
          return { ok: true, data: checkinSession };
        }
      }

      if (channel === 'files-app:close-session') {
        return { ok: true, data: { closed: true } };
      }

      return { ok: true, data: {} };
    });

    const wrapper = mount(DocumentEditorShell, {
      props: {
        dataSource:   makeDataSource(),
        item:         makeHtmlItem(),
        collectionId: 'col_home',
      },
    });

    await flushPromises();
    expect(capturedEditorProps.previewUrl).toBe(initialSession.previewUrl);

    // 1. HTML anchor click (`requestFileNavigation`) with traversal passes raw `../outside.html` to openSession and refuses to emit `navigate` when denied.
    capturedEditorProps.onNavigate?.('../outside.html');
    await flushPromises();

    expect(ipcInvokeMock).toHaveBeenCalledWith('files-app:open-session', {
      collectionId:      'col_home',
      rootFolder:        'Projects/goal-journal',
      page:              '../outside.html',
      previousSessionId: initialSession.sessionId,
    });
    expect(wrapper.emitted('navigate')).toBeUndefined();

    // 2. Attach fake iframe via `onFrameRender` and send `app.navigate` RPC over MessageChannel to verify `filesAppBridge.onNavigate` also enforces `openSession` and preserves `PATH_DENIED`.
    const postedToFrame: { data: unknown; transfer?: unknown[] }[] = [];
    const fakeContentWindow = {
      postMessage: vi.fn((data: unknown, _origin: string, transfer?: unknown[]) => {
        postedToFrame.push({ data, transfer });
      }),
    };
    const fakeIframe = {
      contentWindow:       fakeContentWindow,
      addEventListener:    vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLIFrameElement;

    capturedEditorProps.onFrameRender?.({
      frame:       fakeIframe,
      useSavedUrl: true,
      previewUrl:  initialSession.previewUrl,
    });
    const helloEvent = new MessageEvent('message', {
      origin: 'null',
      data:   { type: 'sulla-app-hello', nonce: initialSession.nonce },
    });

    Object.defineProperty(helloEvent, 'source', { value: fakeContentWindow });
    window.dispatchEvent(helloEvent);

    expect(postedToFrame).toHaveLength(1);
    const guestPort = postedToFrame[0].transfer?.[0] as MessagePort;

    expect(guestPort).toBeDefined();
    openPorts.push(guestPort);
    guestPort.start();

    const deniedRpc = await sendPortRpc(guestPort, 'nav_denied', 'app.navigate', { page: 'unlisted.html' });

    expect(deniedRpc.result).toEqual({
      ok:    false,
      code:  'PATH_DENIED',
      error: 'Target page is outside manifest allowlist.',
    });
    expect(wrapper.emitted('navigate')).toBeUndefined();

    // 3. Allowed relative navigation via `requestFileNavigation` updates previewUrl with preserved query/hash and emits resolved activePage.
    capturedEditorProps.onNavigate?.('./checkin.html?day=2#top');
    await flushPromises();

    expect(ipcInvokeMock).toHaveBeenCalledWith('files-app:open-session', {
      collectionId:      'col_home',
      rootFolder:        'Projects/goal-journal',
      page:              'checkin.html?day=2#top',
      previousSessionId: initialSession.sessionId,
    });
    expect(capturedEditorProps.previewUrl).toBe(
      'sulla-files-preview://660e8400-e29b-41d4-a716-446655440000/checkin.html?day=2#top',
    );
    expect(wrapper.emitted('navigate')).toEqual([['checkin.html']]);

    wrapper.unmount();
    await flushPromises();
  });

  // Story: Ordinary HTML files without a Files App manifest keep direct link navigation without calling files-app:open-session
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md (S4)
  // Catches: accidentally routing ordinary non-Files-App HTML preview navigation through filesAppIpc.openSession
  it('emits navigate directly for ordinary HTML files when no Files App session is active', async () => {
    ipcInvokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'files-app:inspect') {
        return {
          ok:   true,
          data: makeInspectResult({ hasManifest: false, valid: false, pageAllowed: false }),
        };
      }

      return { ok: true, data: {} };
    });

    const wrapper = mount(DocumentEditorShell, {
      props: {
        dataSource:   makeDataSource(),
        item:         makeHtmlItem('file_plain', 'Notes/plain.html'),
        collectionId: 'col_home',
      },
    });

    await flushPromises();
    capturedEditorProps.onNavigate?.('other.html');
    await flushPromises();

    expect(ipcInvokeMock).not.toHaveBeenCalledWith('files-app:open-session', expect.anything());
    expect(wrapper.emitted('navigate')).toEqual([['other.html']]);

    wrapper.unmount();
    await flushPromises();
  });

  // Story: DocumentEditorShell mounts valid interactive Files Apps immediately with zero trust banner, recovers once on authority-changed, and falls back to read-only HTML preview on open failure or closed/shutdown
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md & ACCEPTANCE-files-app-permissions.md (S4, A1, A8)
  // Catches: permission banner rendering, blank iframe after authority-changed revocation, unbounded retry loops, or missing regular HTML fallback when openSession fails
  it('recovers once on authority-changed and falls back cleanly to regular HTML preview on closed/shutdown or openSession failure', async () => {
    const session1 = makeSessionInfo({
      sessionId:  'sess_doc_auth_1',
      previewUrl: 'sulla-files-preview://11111111-1111-4111-8111-111111111111/morning-report.html',
    });
    const session2 = makeSessionInfo({
      sessionId:  'sess_doc_auth_2',
      previewUrl: 'sulla-files-preview://22222222-2222-4222-8222-222222222222/morning-report.html',
    });
    let openCount = 0;

    ipcInvokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'files-app:inspect') return { ok: true, data: makeInspectResult() };
      if (channel === 'files-app:open-session') {
        openCount += 1;

        return { ok: true, data: openCount === 1 ? session1 : session2 };
      }
      if (channel === 'files-app:close-session') return { ok: true, data: { closed: true } };

      return { ok: true, data: {} };
    });

    const dataSource = makeDataSource();
    const wrapper = mount(DocumentEditorShell, {
      props: {
        dataSource,
        item:         makeHtmlItem(),
        collectionId: 'col_home',
      },
    });

    await flushPromises();
    expect(capturedEditorProps.previewUrl).toBe(session1.previewUrl);
    expect(capturedEditorProps.sandboxFlags).toBe('allow-scripts allow-forms allow-modals');
    expect(ipcInvokeMock.mock.calls.map(([ch]) => ch)).toEqual(['files-app:inspect', 'files-app:open-session']);

    // Attach host bridge so IPC session-revoked listener is active for session1.
    const fakeIframe = {
      contentWindow:       { postMessage: vi.fn() },
      addEventListener:    vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLIFrameElement;

    capturedEditorProps.onFrameRender?.({
      frame:       fakeIframe,
      useSavedUrl: true,
      previewUrl:  session1.previewUrl,
    });

    // authority-changed triggers a single bounded recovery (re-inspect + fresh openSession).
    emitIpcPush('files-app:session-revoked', { sessionId: session1.sessionId, reason: 'authority-changed' });
    await flushPromises();

    expect(openCount).toBe(2);
    expect(capturedEditorProps.previewUrl).toBe(session2.previewUrl);

    // Attach host bridge for session2, then emit 'closed' -> falls back to read-only regular HTML preview without reopening.
    capturedEditorProps.onFrameRender?.({
      frame:       fakeIframe,
      useSavedUrl: true,
      previewUrl:  session2.previewUrl,
    });
    emitIpcPush('files-app:session-revoked', { sessionId: session2.sessionId, reason: 'closed' });
    await flushPromises();

    expect(openCount).toBe(2);
    expect(capturedEditorProps.previewUrl).toBe('sulla-files-preview://plain_tok/morning-report.html');
    expect(capturedEditorProps.sandboxFlags).toBeUndefined();

    wrapper.unmount();
    await flushPromises();

    // Also verify initial openSession failure falls back cleanly to regular read-only HTML preview.
    ipcInvokeMock.mockReset();
    ipcInvokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'files-app:inspect') return { ok: true, data: makeInspectResult() };
      if (channel === 'files-app:open-session') return { ok: false, code: 'FORBIDDEN', error: 'Session cap reached.' };

      return { ok: true, data: {} };
    });

    const fallbackWrapper = mount(DocumentEditorShell, {
      props: {
        dataSource:   makeDataSource(),
        item:         makeHtmlItem(),
        collectionId: 'col_home',
      },
    });

    await flushPromises();
    expect(capturedEditorProps.previewUrl).toBe('sulla-files-preview://plain_tok/morning-report.html');
    expect(capturedEditorProps.sandboxFlags).toBeUndefined();

    fallbackWrapper.unmount();
    await flushPromises();
  });
});
